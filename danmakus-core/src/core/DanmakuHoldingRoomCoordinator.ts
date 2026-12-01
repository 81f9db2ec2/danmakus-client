import { cloneHoldingRoomShortfall, type DanmakuConfig, type RuntimeRoomPullShortfallDto } from '../types/index.js';
import { RuntimeConnection } from './RuntimeConnection.js';
import { ScopedLogger } from './Logger.js';
import { StreamerStatusManager } from './StreamerStatusManager.js';

type RoomPriority = 'high' | 'normal' | 'low' | 'server';

interface ConnectionInfoLike {
  roomId: number;
  priority: RoomPriority;
  connectedAt: number;
}

interface QueuedRoomConnect {
  roomId: number;
  priority: RoomPriority;
}

interface HoldingRoomResult {
  holdingRooms: number[];
  newlyAssignedRooms: number[];
  droppedRooms: number[];
  effectiveCapacity: number;
  nextRequestAfter?: number | null;
  shortfall?: RuntimeRoomPullShortfallDto | null;
}

interface DanmakuHoldingRoomContext {
  isRunning(): boolean;
  isStopping(): boolean;
  getConfig(): DanmakuConfig;
  getRuntimeConnection(): Pick<RuntimeConnection, 'getConnectionState' | 'sendStateReport'> | undefined;
  getStatusManager(): StreamerStatusManager | undefined;
  getRecordingRoomIds(): number[];
  getConnections(): Map<number, ConnectionInfoLike>;
  disconnectFromRoom(roomId: number): void;
  connectToRoom(roomId: number, priority: RoomPriority): Promise<void>;
  updateConnections(): void;
  refreshStatusNow(): void;
  updateHoldingRooms(roomIds: number[]): void;
  getRoomConnectStartInterval(): number;
  getRoomConnectCooldownUntil?: () => number;
  notifyStatusChanged(): void;
  logger: ScopedLogger;
}

interface DanmakuHoldingRoomInitialState {
  holdingRoomIds?: number[];
  lastRoomAssigned?: number;
  holdingRoomShortfall?: RuntimeRoomPullShortfallDto | null;
}

// 本地持有但长时间连不上的房间释放窗口：与后端 sticky lease（8min）对齐，
// 避免后端重启/网络长波动期间本地过早释放仍应保留的房间。
const STALE_HOLDING_ROOM_RELEASE_MS = 8 * 60 * 1000;

export class DanmakuHoldingRoomCoordinator {
  private readonly context: DanmakuHoldingRoomContext;
  private holdingRoomIds: number[] = [];
  private readonly pendingAssignedRoomIds = new Set<number>();
  private queuedRoomConnects: QueuedRoomConnect[] = [];
  private queuedRoomIds: Set<number> = new Set();
  private roomConnectQueueTimer?: ReturnType<typeof setTimeout>;
  private lastRoomConnectStartAt = 0;
  private lastRoomAssigned?: number;
  private holdingRoomShortfall: RuntimeRoomPullShortfallDto | null = null;
  private nextHoldingRoomRequestAt = 0;
  private readonly holdingRoomDisconnectedAt = new Map<number, number>();
  constructor(context: DanmakuHoldingRoomContext, initialState?: DanmakuHoldingRoomInitialState) {
    this.context = context;
    if (initialState?.holdingRoomIds) {
      this.holdingRoomIds = Array.from(new Set(
        initialState.holdingRoomIds.filter(roomId => Number.isFinite(roomId) && roomId > 0)
      ));
    }
    this.lastRoomAssigned = initialState?.lastRoomAssigned;
    this.holdingRoomShortfall = cloneHoldingRoomShortfall(initialState?.holdingRoomShortfall);
    this.refreshHoldingRoomDisconnectState(Date.now());
  }

  getHoldingRoomIds(): number[] {
    return [...this.holdingRoomIds];
  }

  replaceHoldingRoomIds(roomIds: number[]): void {
    this.setHoldingRoomIds([...roomIds]);
  }

  getLastRoomAssigned(): number | undefined {
    return this.lastRoomAssigned;
  }

  getHoldingRoomShortfall(): RuntimeRoomPullShortfallDto | null {
    if (this.holdingRoomShortfall !== null) {
      return cloneHoldingRoomShortfall(this.holdingRoomShortfall);
    }

    if (!this.context.isRunning() || this.context.isStopping()) {
      return null;
    }

    const config = this.context.getConfig();
    const capacity = this.resolveConnectionCapacity(config);
    if (capacity <= 0) {
      return null;
    }

    const currentCount = this.holdingRoomIds.length;
    const missingCount = capacity - currentCount;
    if (missingCount <= 0) {
      return null;
    }

    return {
      reason: 'no_candidates',
      candidateCount: currentCount,
      assignableCandidateCount: currentCount,
      blockedBySameAccountCount: 0,
      blockedByOtherAccountsCount: 0,
      missingCount,
    };
  }

  getNextHoldingRoomRequestAt(): number {
    return this.nextHoldingRoomRequestAt;
  }

  setNextHoldingRoomRequestAt(value: number): void {
    this.nextHoldingRoomRequestAt = value;
  }

  resetState(): void {
    this.clearQueuedRoomConnects();
    this.setHoldingRoomIds([]);
    this.pendingAssignedRoomIds.clear();
    this.setLastRoomAssigned(undefined);
    this.setHoldingRoomShortfall(null);
    this.holdingRoomDisconnectedAt.clear();
  }

  removeHoldingRoom(roomId: number): boolean {
    const nextHoldingRoomIds = this.holdingRoomIds.filter(id => id !== roomId);
    if (nextHoldingRoomIds.length === this.holdingRoomIds.length) {
      return false;
    }

    this.setHoldingRoomIds(nextHoldingRoomIds);
    this.pendingAssignedRoomIds.delete(roomId);
    this.context.updateHoldingRooms(nextHoldingRoomIds);
    return true;
  }

  applyConnectionsUpdate(): void {
    if (!this.context.isRunning() || this.context.isStopping()) {
      return;
    }

    const now = Date.now();
    const config = this.context.getConfig();
    const statusManager = this.ensureStatusManager();
    const runtimeConnected = this.context.getRuntimeConnection()?.getConnectionState() ?? false;

    this.pruneOfflineHoldingRooms(statusManager);
    this.refreshHoldingRoomDisconnectState(now);
    this.releaseStaleDisconnectedHoldingRooms(now);
    const capacity = this.resolveConnectionCapacity(config);
    this.trimHoldingRoomsToCapacity(capacity);

    const roomsToConnect = this.resolveRoomsToConnect(statusManager, capacity);
    const currentConnections = Array.from(this.context.getConnections().keys());
    const targetRooms = roomsToConnect.map(room => room.roomId);

    if (!runtimeConnected) {
      for (const roomId of currentConnections) {
        if (!targetRooms.includes(roomId)) {
          targetRooms.push(roomId);
        }
      }
    }

    for (const queuedRoomId of Array.from(this.queuedRoomIds)) {
      if (!targetRooms.includes(queuedRoomId)) {
        this.removeQueuedRoomConnect(queuedRoomId);
      }
    }

    for (const roomId of currentConnections) {
      if (!targetRooms.includes(roomId)) {
        this.context.disconnectFromRoom(roomId);
      }
    }

    for (const roomConfig of roomsToConnect) {
      if (!this.context.getConnections().has(roomConfig.roomId)) {
        this.queueRoomConnect(roomConfig.roomId, roomConfig.priority);
      }
    }

    if (runtimeConnected) {
      this.reportHoldingRoomState('connections-update');
    }
  }

  pruneOfflineHoldingRooms(statusManager: StreamerStatusManager): void {
    if (this.holdingRoomIds.length === 0) {
      return;
    }

    const keep: number[] = [];
    const removed: number[] = [];

    for (const roomId of this.holdingRoomIds) {
      if (!Number.isFinite(roomId) || roomId <= 0) {
        continue;
      }

      const status = statusManager.getStreamerStatus(roomId);
      if (status?.isLive === false) {
        removed.push(roomId);
        continue;
      }

      keep.push(roomId);
    }

    if (removed.length === 0 && this.areRoomIdsEqual(keep, this.holdingRoomIds)) {
      return;
    }

    this.setHoldingRoomIds(keep);
    this.context.updateHoldingRooms(keep);
    for (const roomId of removed) {
      this.removeQueuedRoomConnect(roomId);
      this.context.disconnectFromRoom(roomId);
    }
    if (removed.length > 0) {
      this.context.logger.info(`移除已下播持有房间: ${removed.join(',')}`);
    }
  }

  trimHoldingRoomsToCapacity(maxConnections: number): void {
    const uniqueRooms = Array.from(new Set(
      this.holdingRoomIds.filter(roomId => Number.isFinite(roomId) && roomId > 0)
    ));
    const capacity = Math.max(0, Math.min(100, Math.floor(maxConnections)));
    const targetSize = capacity;

    if (uniqueRooms.length <= targetSize) {
      if (!this.areRoomIdsEqual(uniqueRooms, this.holdingRoomIds)) {
        this.setHoldingRoomIds(uniqueRooms);
        this.context.updateHoldingRooms(uniqueRooms);
      }
      return;
    }

    const connectedSet = new Set(this.getConnectedHoldingRoomIds());
    const prioritizedRooms = [
      ...uniqueRooms.filter(roomId => connectedSet.has(roomId)),
      ...uniqueRooms.filter(roomId => !connectedSet.has(roomId)),
    ];
    const keep = prioritizedRooms.slice(0, targetSize);
    const dropped = uniqueRooms.filter(roomId => !keep.includes(roomId));

    this.setHoldingRoomIds(keep);
    this.context.updateHoldingRooms(keep);
    for (const roomId of dropped) {
      this.removeQueuedRoomConnect(roomId);
      this.context.disconnectFromRoom(roomId);
    }
    if (dropped.length > 0) {
      this.context.logger.info(`本地持有房间超出剩余槽位，已释放: max=${targetSize}, droppedRooms=${dropped.join(',')}`);
    }
  }

  queueRoomConnect(roomId: number, priority: RoomPriority): void {
    if (!this.context.isRunning() || this.context.isStopping() || roomId <= 0) {
      return;
    }

    if (this.context.getConnections().has(roomId)) {
      return;
    }

    if (this.queuedRoomIds.has(roomId)) {
      const queued = this.queuedRoomConnects.find(item => item.roomId === roomId);
      if (queued) {
        queued.priority = priority;
      }
      return;
    }

    this.queuedRoomConnects = [...this.queuedRoomConnects, { roomId, priority }];
    this.queuedRoomIds.add(roomId);
    this.scheduleQueuedRoomConnect();
  }

  removeQueuedRoomConnect(roomId: number): void {
    if (!this.queuedRoomIds.delete(roomId)) {
      return;
    }
    this.queuedRoomConnects = this.queuedRoomConnects.filter(item => item.roomId !== roomId);
  }

  clearQueuedRoomConnects(): void {
    if (this.roomConnectQueueTimer) {
      clearTimeout(this.roomConnectQueueTimer);
      this.roomConnectQueueTimer = undefined;
    }
    this.queuedRoomConnects = [];
    this.queuedRoomIds.clear();
    this.lastRoomConnectStartAt = 0;
  }

  rescheduleQueuedRoomConnect(): void {
    if (this.roomConnectQueueTimer) {
      clearTimeout(this.roomConnectQueueTimer);
      this.roomConnectQueueTimer = undefined;
    }
    this.scheduleQueuedRoomConnect();
  }

  scheduleQueuedRoomConnect(): void {
    if (
      this.roomConnectQueueTimer
      || this.queuedRoomConnects.length === 0
      || !this.context.isRunning()
      || this.context.isStopping()
    ) {
      return;
    }

    const now = Date.now();
    const elapsed = now - this.lastRoomConnectStartAt;
    const intervalWaitMs = this.lastRoomConnectStartAt === 0
      ? 0
      : Math.max(0, this.context.getRoomConnectStartInterval() - elapsed);
    const cooldownUntil = this.context.getRoomConnectCooldownUntil?.() ?? 0;
    const cooldownWaitMs = cooldownUntil > now ? cooldownUntil - now : 0;
    const waitMs = Math.max(intervalWaitMs, cooldownWaitMs);

    this.roomConnectQueueTimer = setTimeout(() => {
      this.roomConnectQueueTimer = undefined;
      void this.processQueuedRoomConnect();
    }, waitMs);
  }

  async processQueuedRoomConnect(): Promise<void> {
    if (!this.context.isRunning() || this.context.isStopping()) {
      this.clearQueuedRoomConnects();
      return;
    }

    const cooldownUntil = this.context.getRoomConnectCooldownUntil?.() ?? 0;
    if (cooldownUntil > Date.now()) {
      this.scheduleQueuedRoomConnect();
      return;
    }

    const next = this.queuedRoomConnects.shift();
    if (!next) {
      return;
    }
    this.queuedRoomIds.delete(next.roomId);

    if (!this.context.getConnections().has(next.roomId) && this.isRoomStillDesired(next.roomId)) {
      this.lastRoomConnectStartAt = Date.now();
      await this.context.connectToRoom(next.roomId, next.priority);
    }

    if (this.queuedRoomConnects.length > 0) {
      this.scheduleQueuedRoomConnect();
    } else {
      this.prunePendingAssignedRooms();
      if (!this.hasPendingRoomConnections()) {
        this.reportHoldingRoomState('all-rooms-connected', { force: true });
      }
    }
  }

  isRoomStillDesired(roomId: number): boolean {
    const statusManager = this.context.getStatusManager();
    if (roomId <= 0 || !statusManager) {
      return false;
    }

    const config = this.context.getConfig();
    const roomsToConnect = this.resolveRoomsToConnect(statusManager, this.resolveConnectionCapacity(config));
    return roomsToConnect.some(item => item.roomId === roomId);
  }

  private resolveRoomsToConnect(
    statusManager: StreamerStatusManager,
    maxConnections: number
  ): { roomId: number; priority: 'high' | 'server' }[] {
    const recordingRooms = this.context.getRecordingRoomIds();

    return statusManager.getRoomsToConnect(
      recordingRooms,
      this.holdingRoomIds,
      maxConnections
    );
  }

  clearHoldingRooms(): void {
    const previousShortfall = this.getHoldingRoomShortfall();
    if (this.holdingRoomIds.length === 0 && previousShortfall === null) {
      return;
    }

    this.setHoldingRoomShortfall(null);
    if (this.holdingRoomIds.length === 0) {
      this.context.notifyStatusChanged();
      return;
    }

    const removedRooms = [...this.holdingRoomIds];
    this.setHoldingRoomIds([]);
    for (const roomId of removedRooms) {
      this.removeQueuedRoomConnect(roomId);
      this.context.disconnectFromRoom(roomId);
    }

    this.context.updateHoldingRooms([]);
    this.context.refreshStatusNow();
    this.context.updateConnections();
    this.context.notifyStatusChanged();
  }

  getConnectedRoomIds(): number[] {
    return Array.from(this.context.getConnections().keys())
      .filter(roomId => Number.isFinite(roomId) && roomId > 0)
      .map(roomId => Math.floor(roomId));
  }

  getConnectedHoldingRoomIds(): number[] {
    const holdingRoomSet = new Set(this.holdingRoomIds);
    return Array.from(this.context.getConnections().values())
      .filter(connection => holdingRoomSet.has(connection.roomId))
      .map(connection => connection.roomId)
      .filter(roomId => Number.isFinite(roomId) && roomId > 0);
  }

  getStateReportPayload(reason: string = 'heartbeat-sync'): {
    holdingRooms: number[];
    connectedRooms: number[];
    desiredCount?: number;
    capacity?: number;
    capacityOverride?: number;
    reason?: string;
  } | null {
    if (!this.context.isRunning() || this.context.isStopping()) {
      return null;
    }
    const config = this.context.getConfig();
    const capacityOverride = this.resolveCapacityOverride(config);
    const capacity = this.resolveConnectionCapacity(config);
    const desiredCount = Math.max(0, capacity - this.holdingRoomIds.length);
    const connectedRooms = Array.from(this.context.getConnections().keys())
      .filter(roomId => Number.isFinite(roomId) && roomId > 0)
      .map(roomId => Math.floor(roomId));

    return {
      reason,
      holdingRooms: [...this.holdingRoomIds],
      connectedRooms,
      desiredCount,
      capacity,
      capacityOverride,
    };
  }

  reportHoldingRoomState(
    reason: string = 'capacity-refresh',
    options?: { force?: boolean }
  ): boolean {
    const runtimeConnection = this.context.getRuntimeConnection();
    if (!runtimeConnection?.getConnectionState()) {
      return false;
    }
    if (!this.isServerAssignmentRequestEnabled()) {
      this.clearHoldingRooms();
      return false;
    }
    if (this.hasPendingRoomConnections()) {
      return false;
    }

    const config = this.context.getConfig();
    const capacityOverride = this.resolveCapacityOverride(config);
    const capacity = this.resolveConnectionCapacity(config);
    const desiredCount = Math.max(0, capacity - this.holdingRoomIds.length);
    if (desiredCount <= 0 && !options?.force) {
      if (this.holdingRoomShortfall !== null) {
        this.setHoldingRoomShortfall(null);
        this.context.notifyStatusChanged();
      }
      return false;
    }

    const connectedRooms = Array.from(this.context.getConnections().keys())
      .filter(roomId => Number.isFinite(roomId) && roomId > 0)
      .map(roomId => Math.floor(roomId));

    return runtimeConnection.sendStateReport({
      reason,
      holdingRooms: [...this.holdingRoomIds],
      connectedRooms,
      desiredCount,
      capacity,
      capacityOverride,
    });
  }

  applyHoldingRoomResult(result: HoldingRoomResult): void {
    const previous = Array.from(new Set(this.holdingRoomIds.filter(roomId => Number.isFinite(roomId) && roomId > 0)));
    const next = Array.from(new Set(result.holdingRooms.filter(roomId => Number.isFinite(roomId) && roomId > 0)));
    const previousShortfall = this.getHoldingRoomShortfall();
    const nextExplicitShortfall = cloneHoldingRoomShortfall(result.shortfall);
    const removedRooms = previous.filter(roomId => !next.includes(roomId));
    const addedRooms = next.filter(roomId => !previous.includes(roomId));
    const holdingRoomsChanged = !this.areRoomIdsEqual(previous, next);
    const zombieConnectedRooms = Array.from(this.context.getConnections().keys())
      .filter(roomId => Number.isFinite(roomId) && roomId > 0 && !next.includes(roomId));
    const roomsToDisconnect = Array.from(new Set([...removedRooms, ...zombieConnectedRooms]));

    this.setHoldingRoomIds(next);
    this.setHoldingRoomShortfall(nextExplicitShortfall);
    const nextShortfall = this.getHoldingRoomShortfall();
    const shortfallChanged = !this.areHoldingRoomShortfallsEqual(previousShortfall, nextShortfall);
    for (const roomId of addedRooms) {
      if (!this.context.getConnections().has(roomId)) {
        this.pendingAssignedRoomIds.add(roomId);
      }
    }
    this.nextHoldingRoomRequestAt = typeof result.nextRequestAfter === 'number' && result.nextRequestAfter > 0
      ? result.nextRequestAfter
      : 0;

    const lastAssignedRoom = addedRooms.length > 0
      ? addedRooms[addedRooms.length - 1]
      : (result.newlyAssignedRooms.length > 0 ? result.newlyAssignedRooms[result.newlyAssignedRooms.length - 1] : undefined);
    if (typeof lastAssignedRoom === 'number' && lastAssignedRoom > 0) {
      this.setLastRoomAssigned(lastAssignedRoom);
    }

    if (!holdingRoomsChanged && roomsToDisconnect.length === 0) {
      if (shortfallChanged) {
        this.context.notifyStatusChanged();
      }
      return;
    }

    for (const roomId of roomsToDisconnect) {
      this.removeQueuedRoomConnect(roomId);
      this.context.disconnectFromRoom(roomId);
    }

    this.context.updateHoldingRooms(next);
    this.context.refreshStatusNow();
    this.context.updateConnections();
    this.context.notifyStatusChanged();
  }

  private isServerAssignmentRequestEnabled(config: DanmakuConfig = this.context.getConfig()): boolean {
    return this.resolveConnectionCapacity(config) > 0;
  }

  private resolveConnectionCapacity(
    config: DanmakuConfig = this.context.getConfig(),
    maxConnections: number = config.maxConnections
  ): number {
    return Math.max(0, Math.min(this.resolveCapacityOverride(config) ?? Math.floor(maxConnections), 100));
  }

  private resolveCapacityOverride(config: DanmakuConfig): number | undefined {
    const overrideValue = Number(config.capacityOverride);
    return Number.isFinite(overrideValue) && overrideValue > 0
      ? Math.min(100, Math.floor(overrideValue))
      : undefined;
  }

  private setHoldingRoomIds(roomIds: number[]): void {
    this.holdingRoomIds = roomIds;
    const roomIdSet = new Set(roomIds);
    for (const trackedRoomId of Array.from(this.holdingRoomDisconnectedAt.keys())) {
      if (!roomIdSet.has(trackedRoomId)) {
        this.holdingRoomDisconnectedAt.delete(trackedRoomId);
      }
    }
    this.prunePendingAssignedRooms(roomIdSet);
  }

  private hasPendingRoomConnections(): boolean {
    this.prunePendingAssignedRooms();
    return this.queuedRoomIds.size > 0 || this.pendingAssignedRoomIds.size > 0;
  }

  private prunePendingAssignedRooms(roomIdSet: Set<number> = new Set(this.holdingRoomIds)): void {
    for (const roomId of Array.from(this.pendingAssignedRoomIds)) {
      if (!roomIdSet.has(roomId) || this.context.getConnections().has(roomId)) {
        this.pendingAssignedRoomIds.delete(roomId);
      }
    }
  }

  private setLastRoomAssigned(value: number | undefined): void {
    this.lastRoomAssigned = value;
  }

  private setHoldingRoomShortfall(value: RuntimeRoomPullShortfallDto | null): void {
    this.holdingRoomShortfall = cloneHoldingRoomShortfall(value);
  }

  private areHoldingRoomShortfallsEqual(
    left: RuntimeRoomPullShortfallDto | null | undefined,
    right: RuntimeRoomPullShortfallDto | null | undefined
  ): boolean {
    const lhs = left ?? null;
    const rhs = right ?? null;
    return (lhs?.reason ?? null) === (rhs?.reason ?? null)
      && (lhs?.missingCount ?? null) === (rhs?.missingCount ?? null)
      && (lhs?.candidateCount ?? null) === (rhs?.candidateCount ?? null)
      && (lhs?.assignableCandidateCount ?? null) === (rhs?.assignableCandidateCount ?? null)
      && (lhs?.blockedBySameAccountCount ?? null) === (rhs?.blockedBySameAccountCount ?? null)
      && (lhs?.blockedByOtherAccountsCount ?? null) === (rhs?.blockedByOtherAccountsCount ?? null);
  }

  private refreshHoldingRoomDisconnectState(now: number): void {
    const connectedHoldingRoomIds = new Set(this.getConnectedHoldingRoomIds());

    for (const roomId of this.holdingRoomIds) {
      if (connectedHoldingRoomIds.has(roomId)) {
        this.holdingRoomDisconnectedAt.delete(roomId);
        continue;
      }

      if (!this.holdingRoomDisconnectedAt.has(roomId)) {
        this.holdingRoomDisconnectedAt.set(roomId, now);
      }
    }
  }

  private releaseStaleDisconnectedHoldingRooms(now: number): void {
    if (this.holdingRoomIds.length === 0) {
      return;
    }

    const staleRoomIds = this.holdingRoomIds.filter((roomId) => {
      if (this.context.getConnections().has(roomId) || this.queuedRoomIds.has(roomId)) {
        return false;
      }

      const disconnectedAt = this.holdingRoomDisconnectedAt.get(roomId);
      return typeof disconnectedAt === 'number' && now - disconnectedAt >= STALE_HOLDING_ROOM_RELEASE_MS;
    });
    if (staleRoomIds.length === 0) {
      return;
    }

    const staleRoomIdSet = new Set(staleRoomIds);
    const nextHoldingRoomIds = this.holdingRoomIds.filter(roomId => !staleRoomIdSet.has(roomId));
    this.setHoldingRoomIds(nextHoldingRoomIds);
    this.context.updateHoldingRooms(nextHoldingRoomIds);
    this.context.logger.info(`释放长时间未连上的持有房间: ${staleRoomIds.join(',')}`);
  }

  private ensureStatusManager(): StreamerStatusManager {
    const statusManager = this.context.getStatusManager();
    if (!statusManager) {
      throw new Error('状态管理器尚未初始化');
    }
    return statusManager;
  }

  private areRoomIdsEqual(left: number[], right: number[]): boolean {
    if (left.length !== right.length) {
      return false;
    }

    return left.every((roomId, index) => roomId === right[index]);
  }
}
