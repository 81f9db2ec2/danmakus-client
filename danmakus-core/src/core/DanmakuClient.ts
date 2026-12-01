import { EventEmitter } from 'eventemitter3';
import { LiveWS } from '@laplace.live/ws/client';
import { AuthManager } from './AuthManager.js';
import { BilibiliLiveWsAuthApi, BilibiliRiskControlError } from './BilibiliLiveWsAuthApi.js';
import { ConfigManager } from './ConfigManager.js';
import { RuntimeConnection } from './RuntimeConnection.js';
import { RuntimeEndpoints } from './RuntimeEndpoints.js';
import { StreamerStatusManager } from './StreamerStatusManager.js';
import { AccountApiClient } from './AccountApiClient.js';
import { normalizeCookieHeader, readCookieValue } from './BilibiliCookie.js';
import { DanmakuMessageQueue } from './DanmakuMessageQueue.js';
import { DanmakuHoldingRoomCoordinator } from './DanmakuHoldingRoomCoordinator.js';
import { DanmakuControlState } from './DanmakuControlState.js';
import { DanmakuExtractor } from './DanmakuExtractor.js';
import {
  type DanmakuMessage,
  type DanmakuClientEvents,
  type DanmakuConfig,
  type CliOptions,
  type CoreControlConfigDto,
  type CoreControlStateSnapshot,
  type LiveWsConnection,
  type LiveWsRoomConfig,
  type StreamerStatus,
  type CoreSyncTagSnapshot,
  type CoreRuntimeStateDto,
  type ErrorCategory,
  type ClientErrorRecord,
  type RecordingInfoDto,
  type UserInfo,
  type LocalAuthCredentials,
  cloneHoldingRoomShortfall,
} from '../types/index.js';
import { ScopedLogger, normalizeLogLevel } from './Logger.js';

const ERROR_HISTORY_MIN_LIMIT = 10;
const ROOM_CONNECT_START_INTERVAL = 10_000;
const ACTIVE_RUNTIME_ERROR_RETENTION_MS = 5 * 60 * 1000;
const LIVEWS_CONNECT_ATTEMPT_TIMEOUT_MS = 5_000;
const LIVEWS_HEARTBEAT_TIMEOUT_MS = 45_000;
const GAIA_RISK_CONTROL_BACKOFF_MS = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
] as const;
const GENERIC_RISK_CONTROL_BACKOFF_MS = [
  60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
] as const;

function formatCooldownDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} 分钟`;
}

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(16).slice(2);
  return `client-${Date.now().toString(36)}-${random}`;
}

interface ConnectionInfo {
  connection: LiveWsConnection;
  roomId: number;
  resolvedRoomId: number;
  streamerUid: number | null;
  priority: 'high' | 'normal' | 'low' | 'server';
  connectedAt: number;
}

interface ClientErrorContext {
  category?: ErrorCategory;
  code?: string;
  recoverable?: boolean;
  roomId?: number;
}

type CookieSource = 'local' | 'cookieCloud';
type NormalizedCookieRuntimeConfig = {
  enabled: boolean;
  key?: string;
  password?: string;
  host: string;
  refreshInterval: number;
};
type LiveWsConnectionOptions = {
  roomId?: number;
  address?: string;
  fallbackAddresses?: string[];
  tcpPort?: number;
  fallbackTcpPorts?: Array<number | undefined>;
  key?: string;
  uid?: number;
  buvid?: string;
  protover?: 1 | 2 | 3;
};

export class DanmakuClient extends EventEmitter<DanmakuClientEvents> {
  private logger: ScopedLogger;
  private configManager: ConfigManager;
  private authManager!: AuthManager;
  private bilibiliLiveWsAuthApi!: BilibiliLiveWsAuthApi;
  private baseLocalCookieProvider?: () => string | null | undefined;
  private baseLocalRefreshTokenProvider?: () => string | null | undefined;
  private onLocalAuthUpdated?: (credentials: LocalAuthCredentials) => void | Promise<void>;
  private interactiveLoginProvider?: () => Promise<string | LocalAuthCredentials | null | undefined>;
  private ephemeralLocalCookie = '';
  private ephemeralLocalRefreshToken = '';
  private liveWsConfigProvider?: (roomId: number) => Promise<LiveWsRoomConfig | null | undefined>;
  private liveWsConnectionFactory?: (roomId: number, options: LiveWsRoomConfig) => Promise<LiveWsConnection>;
  private runtimeConnection?: RuntimeConnection;
  private statusManager?: StreamerStatusManager;
  private accountClient?: AccountApiClient;
  // 上传/同步/心跳/主播状态共用的唯一地址源，跟随服务端下发的 runtimeUrl。
  private readonly runtimeEndpoints: RuntimeEndpoints;
  private clientId: string;
  private connections: Map<number, ConnectionInfo> = new Map();
  private holdingRoomCoordinator: DanmakuHoldingRoomCoordinator;
  private controlState: DanmakuControlState;
  private isRunning: boolean = false;
  private updateConnectionsTimer?: ReturnType<typeof setTimeout>;
  private accountConfigTag: string | null = null;
  private clientsTag: string | null = null;
  private recordingTag: string | null = null;
  private userInfo: UserInfo | null = null;
  private remoteClients: CoreRuntimeStateDto[] = [];
  private recordings: RecordingInfoDto[] = [];
  private recordingRoomIds: number[] = [];
  private messageQueue: DanmakuMessageQueue;
  private readonly danmakuExtractor = new DanmakuExtractor();
  /** JSONata 求值是异步的，串成一条链保证事件按到达顺序入队 */
  private extractionChain: Promise<void> = Promise.resolve();
  private isStopping = false;
  private messageCount = 0;
  private messageCmdCountMap: Record<string, number> = {};
  private roomMessageCountMap: Record<string, number> = {};
  private activeError: ClientErrorRecord | null = null;
  private roomConnectStartInterval = ROOM_CONNECT_START_INTERVAL;
  private errorHistoryLimit = 50;
  private recentErrors: ClientErrorRecord[] = [];
  private runtimeGeneration = 0;
  private serverTime?: { unixMs: number; monotonicMs: number };
  private riskControlCooldownUntil = 0;
  private riskControlStrikeCount = 0;
  private riskControlCredentialSignature = '';

  get holdingRoomIds(): number[] {
    return this.holdingRoomCoordinator.getHoldingRoomIds();
  }

  set holdingRoomIds(value: number[]) {
    this.holdingRoomCoordinator.replaceHoldingRoomIds(value);
  }

  get nextHoldingRoomRequestAt(): number {
    return this.holdingRoomCoordinator.getNextHoldingRoomRequestAt();
  }

  set nextHoldingRoomRequestAt(value: number) {
    this.holdingRoomCoordinator.setNextHoldingRoomRequestAt(value);
  }

  constructor(config: Partial<DanmakuConfig> = {}) {
    super();

    this.logger = new ScopedLogger('DanmakuClient', normalizeLogLevel(config.logLevel, 'info'));
    this.clientId = config.clientId || generateClientId();
    this.baseLocalCookieProvider = config.cookieProvider;
    this.baseLocalRefreshTokenProvider = config.refreshTokenProvider;
    this.onLocalAuthUpdated = config.onLocalAuthUpdated;
    this.interactiveLoginProvider = config.interactiveLoginProvider;
    this.liveWsConfigProvider = config.liveWsConfigProvider;
    this.liveWsConnectionFactory = config.liveWsConnectionFactory;
    this.messageQueue = new DanmakuMessageQueue({
      isRunning: () => this.isRunning,
      isStopping: () => this.isStopping,
      getRuntimeConnection: () => this.runtimeConnection,
      getLiveSessionOutbox: () => this.configManager.getConfig().liveSessionOutbox,
      resolveRecordingStreamerUid: (roomId) => this.resolveRoomStreamerUid(roomId),
      logger: this.logger.child('Queue'),
      recordError: (error, context) => this.recordError(error, context),
      emitError: (error, roomId) => {
        this.emit('error', error, roomId);
      },
      emitQueueChanged: (pendingCount) => {
        this.emit('queueChanged', pendingCount);
      },
    });
    this.holdingRoomCoordinator = new DanmakuHoldingRoomCoordinator({
      isRunning: () => this.isRunning,
      isStopping: () => this.isStopping,
      getConfig: () => this.configManager.getConfig(),
      getRuntimeConnection: () => this.runtimeConnection,
      getStatusManager: () => this.statusManager,
      getRecordingRoomIds: () => this.recordingRoomIds,
      getConnections: () => this.connections,
      disconnectFromRoom: (roomId) => this.disconnectFromRoom(roomId),
      connectToRoom: (roomId, priority) => this.connectToRoom(roomId, priority),
      updateConnections: () => this.updateConnections(),
      refreshStatusNow: () => {
        this.statusManager?.refreshNow();
      },
      updateHoldingRooms: (roomIds) => {
        this.statusManager?.updateHoldingRooms(roomIds);
      },
      getRoomConnectStartInterval: () => this.roomConnectStartInterval,
      getRoomConnectCooldownUntil: () => this.riskControlCooldownUntil,
      notifyStatusChanged: () => {
        this.emitStatusChanged();
      },
      logger: this.logger.child('HoldingRooms'),
    });
    this.controlState = new DanmakuControlState({
      requireAccountClient: () => this.ensureAccountClient(),
      getOptionalAccountClient: () => this.accountClient,
      isRunning: () => this.isRunning,
      isStopping: () => this.isStopping,
      isClusterPresenceSyncEnabled: () => Boolean(this.configManager.getConfig().enableClusterPresenceSync),
      logger: this.logger.child('ControlState'),
      emitError: (error) => {
        this.emit('error', error);
      },
      emitControlStateChanged: () => this.emitControlStateChanged(),
      getControlState: () => this.getControlState(),
      applyAccountConfigSnapshot: (remoteConfig, nextTag) => this.applyAccountConfigSnapshot(remoteConfig, nextTag),
      recordError: (error, context) => this.recordError(error, context),
      reportHoldingRoomState: (reason, options) => this.reportHoldingRoomState(reason, options),
      updateConnections: () => this.updateConnections(),
      refreshStatusNow: () => {
        this.statusManager?.refreshNow();
      },
      replaceUserInfo: (userInfo) => {
        this.replaceUserInfo(userInfo);
      },
      replaceRemoteClients: (remoteClients) => {
        this.replaceRemoteClients(remoteClients);
      },
      replaceRecordings: (recordings) => {
        this.replaceRecordings(recordings);
      },
      getRecordingRoomIds: () => this.recordingRoomIds,
      getAccountConfigTag: () => this.accountConfigTag,
      getClientsTag: () => this.clientsTag,
      getRecordingTag: () => this.recordingTag,
      updateSyncTags: (tags) => {
        this.updateControlSyncTags(tags);
      },
      areRoomIdsEqual: (left, right) => this.areRoomIdsEqual(left, right),
    });

    this.configManager = new ConfigManager({
      ...config,
      clientId: this.clientId
    });
    this.configManager.validate();
    this.applyRuntimeTunings(this.configManager.getConfig());

    this.runtimeEndpoints = new RuntimeEndpoints(this.configManager.getConfig().runtimeUrl);

    if (config.accountToken) {
      this.accountClient = new AccountApiClient(
        config.accountToken,
        config.fetchImpl,
        this.runtimeEndpoints
      );
    }

    this.initializeManagers();
  }

  applyCliOptions(options: CliOptions): void {
    if (this.isRunning) {
      throw new Error('客户端运行中不可更新 CLI 配置');
    }
    this.configManager.updateFromCliOptions(options);
    this.configManager.validate();
    this.applyRuntimeTunings(this.configManager.getConfig());
    this.initializeManagers();
  }

  private initializeManagers(): void {
    const finalConfig = this.configManager.getConfig();
    this.applyRuntimeTunings(finalConfig);
    this.rebuildAuthManager(finalConfig);
    this.rebuildLiveWsAuthApi(finalConfig);

    // 更新唯一地址源；上传/同步/心跳/状态四处都懒读它，无需逐个 setX。
    this.runtimeEndpoints.setRuntimeUrl(finalConfig.runtimeUrl);

    if (this.runtimeConnection) {
      void this.runtimeConnection.disconnect().catch(() => undefined);
    }

    this.runtimeConnection = new RuntimeConnection(
      finalConfig.runtimeUrl,
      finalConfig.autoReconnect,
      finalConfig.reconnectInterval,
      this.buildRuntimeHeaders(finalConfig),
      this.logger.child('Runtime'),
      this.runtimeEndpoints,
      finalConfig.clientVersion,
    );
    this.setupRuntimeEvents();

    if (this.statusManager) {
      this.statusManager.stop();
    }

    this.statusManager = new StreamerStatusManager(
      finalConfig.statusCheckInterval,
      finalConfig.runtimeUrl,
      finalConfig.fetchImpl,
      this.logger.child('StatusManager'),
      this.runtimeEndpoints
    );
    this.statusManager.updateHoldingRooms(this.holdingRoomCoordinator.getHoldingRoomIds());
    this.statusManager.updateRecordingRooms(this.recordingRoomIds);
    this.setupStatusManagerEvents();
  }

  /**
   * 设置Runtime事件处理
   */
  private setupRuntimeEvents(): void {
    if (!this.runtimeConnection) {
      return;
    }

    this.runtimeConnection?.setCallbacks?.({
      onRoomAssignPush: (data) => {
        this.logger.info(`收到服务端房间分配推送: holding=[${data.holdingRooms.join(',')}], +[${data.newlyAssigned.join(',')}], -[${data.dropped.join(',')}]`);
        this.holdingRoomCoordinator.applyHoldingRoomResult({
          holdingRooms: data.holdingRooms,
          newlyAssignedRooms: data.newlyAssigned,
          droppedRooms: data.dropped,
          effectiveCapacity: data.effectiveCapacity ?? data.holdingRooms.length,
          nextRequestAfter: data.nextRequestAfter,
          shortfall: data.shortfall,
        });
      },
      onStreamerStatusPush: (updates) => {
        this.statusManager?.applyStatusPush(updates);
      },
      onExtractionRules: (rules) => {
        this.logger.info(`收到服务端解析规则更新: version=${rules.version}, rules=${rules.rules?.length}`);
        this.danmakuExtractor.setRules(rules);
      },
      getStateReportPayload: () => this.holdingRoomCoordinator.getStateReportPayload(),
    });

    this.runtimeConnection.onConnected = () => {
      this.messageQueue.scheduleMessageDispatch(0);
      this.reportHoldingRoomState('connected', { force: true });
      this.updateConnections();
    };

    this.runtimeConnection.onReconnected = () => {
      this.messageQueue.scheduleMessageDispatch(0);
      this.reportHoldingRoomState('reconnected', { force: true });
      this.updateConnections();
    };

    this.runtimeConnection.onDisconnected = (error?: Error) => {
      if (!this.isRunning || this.isStopping) {
        return;
      }

      this.logger.warn('Runtime 连接已断开，保留当前录制并等待恢复', error);
      this.updateConnections();
    };
  }

  /**
   * 设置状态管理器事件处理
   */
  private setupStatusManagerEvents(): void {
    if (!this.statusManager) {
      return;
    }

    this.statusManager.onStatusUpdated = (statuses: StreamerStatus[]) => {
      this.logger.info(`更新主播状态: ${statuses.filter(s => s.isLive).length}/${statuses.length} 在线`);
      this.updateConnections();
      this.emit('streamerStatusUpdated', statuses);
    };
  }

  /**
   * 启动客户端
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('客户端已在运行中');
      return;
    }

    try {
      this.runtimeGeneration += 1;
      this.isStopping = false;
      this.logger.info('正在启动弹幕客户端...');

      await this.prepareAccountConfig();
      this.ensureLiveSessionOutboxConfigured();
      this.logger.info('正在校验 Cookie 状态...');
      await this.ensureCookieReadyForStartup();
      await this.messageQueue.refreshArchiveStats();
      // 连接Runtime
      this.logger.info('连接到Runtime服务器...');
      const runtimeConnection = this.ensureRuntimeConnection();
      const runtimeConnected = await runtimeConnection.connect();
      if (!runtimeConnected) {
        throw new Error(`无法连接到 Runtime 服务器: ${runtimeConnection.getLastConnectError() ?? '未知原因'}`);
      }

      this.isRunning = true;
      this.resetMessageStats();

      // 启动状态管理器
      this.logger.info('启动状态检查器...');
      const statusManager = this.ensureStatusManager();
      statusManager.updateHoldingRooms(this.holdingRoomCoordinator.getHoldingRoomIds());
      statusManager.updateRecordingRooms(this.recordingRoomIds);
      statusManager.start();
      this.reportHoldingRoomState('client-register', { force: true });

      this.logger.info('弹幕客户端启动成功');
      this.messageQueue.scheduleMessageDispatch(0);
      this.controlState.startControlSync();

    } catch (error) {
      this.logger.error('启动弹幕客户端失败:', error);
      // stop() 会清空 activeError，必须在其后记录，否则调用方从 getStatus().lastError 永远看不到失败原因
      await this.stop({ suppressReleaseErrors: true });
      this.recordError(error, { category: 'config', code: 'CLIENT_START_FAILED' });
      throw error;
    }
  }

  /**
   * 停止客户端
   */
  async stop(_options?: { suppressReleaseErrors?: boolean; skipRuntimeRelease?: boolean; }): Promise<void> {
    this.runtimeGeneration += 1;
    this.logger.info('正在停止弹幕客户端...');
    this.isStopping = true;
    this.isRunning = false;

    this.resetAccountConfigSyncState();

    if (this.updateConnectionsTimer) {
      clearTimeout(this.updateConnectionsTimer);
      this.updateConnectionsTimer = undefined;
    }
    this.clearQueuedRoomConnects();

    // 停止状态管理器
    this.statusManager?.stop();

    // 停止所有直播间连接
    for (const [roomId, connInfo] of this.connections) {
      try {
        connInfo.connection.close();
      } catch (error) {
        this.logger.error(`关闭房间 ${roomId} 连接失败:`, error);
      }
    }
    this.connections.clear();

    // 断开Runtime连接
    await this.runtimeConnection?.disconnect();
    this.holdingRoomCoordinator.resetState();
    this.statusManager?.updateHoldingRooms([]);
    this.resetMessageStats();
    this.activeError = null;
    this.recentErrors = [];
    this.clearRiskControlCooldown();
    this.messageQueue.resetState();
    this.serverTime = undefined;
    this.isStopping = false;
    this.logger.info('弹幕客户端已停止');
  }

  /**
   * 更新连接状态
   */
  private updateConnections(): void {
    if (!this.isRunning || this.isStopping) {
      return;
    }

    if (this.updateConnectionsTimer) {
      clearTimeout(this.updateConnectionsTimer);
    }

    this.updateConnectionsTimer = setTimeout(() => {
      this.updateConnectionsTimer = undefined;
      this.applyConnectionsUpdate();
    }, 300);
  }

  private applyConnectionsUpdate(): void {
    this.holdingRoomCoordinator.applyConnectionsUpdate();
  }




  private removeQueuedRoomConnect(roomId: number): void {
    this.holdingRoomCoordinator.removeQueuedRoomConnect(roomId);
  }

  private clearQueuedRoomConnects(): void {
    this.holdingRoomCoordinator.clearQueuedRoomConnects();
  }




  /**
   * 连接到单个房间
   */
  private async connectToRoom(roomId: number, priority: 'high' | 'normal' | 'low' | 'server'): Promise<void> {
    if (!this.isRunning || this.isStopping) {
      return;
    }
    const generation = this.runtimeGeneration;

    if (this.connections.has(roomId)) {
      this.logger.warn(`房间 ${roomId} 已经连接`);
      return;
    }

    try {
      this.logger.info(`正在连接到房间 ${roomId} (优先级: ${priority})...`);

      const connectionOptions = await this.resolveLiveWsConnectionOptions(roomId);
      this.clearRiskControlCooldown();
      if (
        generation !== this.runtimeGeneration
        || !this.isRunning
        || this.isStopping
        || this.connections.has(roomId)
        || !this.isRoomStillDesired(roomId)
      ) {
        return;
      }
      const targetRoomId = typeof connectionOptions.roomId === 'number' && connectionOptions.roomId > 0
        ? connectionOptions.roomId
        : roomId;
      const duplicateConnection = this.findConnectionByResolvedRoomId(targetRoomId, roomId);
      if (duplicateConnection) {
        this.logger.warn(
          `房间 ${roomId} 解析到实际房间 ${targetRoomId}，但该房间已由 ${duplicateConnection.roomId} 占用，跳过重复连接`
        );
        return;
      }
      const { roomId: _resolvedRoomId, ...liveOptions } = connectionOptions;
      const keyLength = typeof liveOptions.key === 'string' ? liveOptions.key.length : 0;
      const addressHost = typeof liveOptions.address === 'string'
        ? (liveOptions.address.replace(/^wss?:\/\//i, '').split('/')[0] || 'unknown')
        : 'none';
      this.logger.info(
        `房间 ${roomId} 鉴权参数: wsRoom=${targetRoomId}, keyLen=${keyLength}, addressHost=${addressHost}, uid=${liveOptions.uid ?? 0}, buvid=${liveOptions.buvid ? 'present' : 'missing'}`
      );
      const roomConfig: LiveWsRoomConfig = {
        address: liveOptions.address ?? '',
        fallbackAddresses: liveOptions.fallbackAddresses,
        tcpPort: liveOptions.tcpPort,
        fallbackTcpPorts: liveOptions.fallbackTcpPorts,
        key: liveOptions.key ?? '',
        uid: liveOptions.uid,
        buvid: liveOptions.buvid,
        protover: liveOptions.protover,
        roomId: targetRoomId
      };
      const { liveWS, awaitedOpen } = await this.createLiveWsConnection(targetRoomId, roomConfig);
      if (
        generation !== this.runtimeGeneration
        || !this.isRunning
        || this.isStopping
        || !this.isRoomStillDesired(roomId)
      ) {
        try {
          liveWS.close();
        } catch {
          // ignore close errors for stale in-flight connection
        }
        return;
      }

      const connectionInfo: ConnectionInfo = {
        connection: liveWS,
        roomId,
        resolvedRoomId: targetRoomId,
        streamerUid: this.resolveRoomStreamerUid(roomId),
        priority,
        connectedAt: Date.now()
      };

      this.connections.set(roomId, connectionInfo);
      // 设置事件监听
      this.setupLiveWSEvents(liveWS, roomId);

      this.emit('connected', roomId);
      this.logger.info(`房间 ${roomId} 连接已创建 (ws room=${targetRoomId})`);
      this.reportHoldingRoomState('room-connected', { force: true });
      if (awaitedOpen) {
        this.logger.info(`房间 ${roomId} WebSocket连接已建立`);
      }

    } catch (error) {
      this.logger.error(`连接到房间 ${roomId} 失败:`, error);
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      const riskControl = this.extractRiskControlInfo(normalizedError);
      if (riskControl) {
        const displayError = this.applyRiskControlCooldown(riskControl, roomId, normalizedError);
        this.recordError(displayError, { category: 'livews', code: 'BILIBILI_RISK_CONTROL', roomId, recoverable: true });
        this.emit('error', displayError, roomId);
      } else {
        this.recordError(normalizedError, { category: 'livews', code: 'LIVEWS_CONNECT_FAILED', roomId, recoverable: true });
        this.emit('error', normalizedError, roomId);
      }
      if (generation === this.runtimeGeneration && this.isRunning && !this.isStopping) {
        this.updateConnections();
      }
    }
  }

  private async resolveLiveWsConnectionOptions(roomId: number): Promise<LiveWsConnectionOptions> {
    const preferredCookie = this.getPreferredCookie();
    const cookie = preferredCookie?.value;
    const uid = this.readUidFromCookie(cookie);
    const buvid = this.readBuvidFromCookie(cookie);
    this.logger.info(
      `房间 ${roomId} 准备获取鉴权: cookieSource=${preferredCookie?.source ?? 'none'}, uid=${uid}, buvid=${buvid ? 'present' : 'missing'}, provider=${this.liveWsConfigProvider ? 'remote' : 'builtin'}`
    );

    const options: LiveWsConnectionOptions = {
      uid,
      protover: 3
    };
    if (buvid) {
      options.buvid = buvid;
    }

    if (!this.liveWsConfigProvider) {
      return this.resolveBuiltinLiveWsConnectionOptions(roomId, options, cookie);
    }

    const remote = await this.liveWsConfigProvider(roomId);
    if (!remote) {
      this.logger.warn(`房间 ${roomId} 鉴权提供器返回空配置，将使用本地默认参数`);
      return options;
    }
    if (!remote.address || !remote.key) {
      throw new Error(`房间 ${roomId} 鉴权信息不完整`);
    }

    const remoteUid = typeof remote.uid === 'number' && Number.isFinite(remote.uid) ? Math.floor(remote.uid) : 0;
    const localUid = typeof options.uid === 'number' && Number.isFinite(options.uid) ? Math.floor(options.uid) : 0;
    const mergedUid = remoteUid > 0 ? remoteUid : localUid;
    if (remoteUid <= 0 && localUid > 0) {
      this.logger.warn(
        `房间 ${roomId} 鉴权配置返回 uid=${remoteUid}，回退使用本地 cookie uid=${localUid}`
      );
    }

    return {
      ...options,
      ...remote,
      uid: mergedUid,
      buvid: remote.buvid ?? options.buvid,
      protover: remote.protover ?? options.protover
    };
  }

  private async resolveBuiltinLiveWsConnectionOptions(
    roomId: number,
    options: LiveWsConnectionOptions,
    cookie?: string
  ): Promise<LiveWsConnectionOptions> {
    const normalizedCookie = typeof cookie === 'string' ? cookie.trim() : '';
    if (!normalizedCookie) {
      throw new Error(`房间 ${roomId} 缺少可用 Cookie，无法获取内置鉴权信息`);
    }

    const resolved = await this.bilibiliLiveWsAuthApi.getRoomConfig(roomId, normalizedCookie);

    return {
      ...options,
      ...resolved,
      uid: typeof resolved.uid === 'number' && resolved.uid > 0 ? resolved.uid : options.uid,
      buvid: resolved.buvid ?? options.buvid,
      protover: resolved.protover ?? options.protover ?? 3
    };
  }

  private async createLiveWsConnection(
    roomId: number,
    roomConfig: LiveWsRoomConfig
  ): Promise<{ liveWS: LiveWsConnection; awaitedOpen: boolean; }> {
    const addresses = this.normalizeLiveWsAddresses(roomConfig.address, roomConfig.fallbackAddresses);
    const fallbackTcpPorts = Array.isArray(roomConfig.fallbackTcpPorts) ? roomConfig.fallbackTcpPorts : [];
    let lastError: unknown = null;

    for (let index = 0; index < addresses.length; index += 1) {
      const address = addresses[index]!;
      const attemptConfig: LiveWsRoomConfig = {
        ...roomConfig,
        address,
        tcpPort: index === 0 ? roomConfig.tcpPort : fallbackTcpPorts[index - 1],
      };

      try {
        const liveWS = this.liveWsConnectionFactory
          ? await this.liveWsConnectionFactory(roomId, attemptConfig)
          : new LiveWS(roomId, attemptConfig) as LiveWsConnection;

        try {
          if (!this.liveWsConnectionFactory && addresses.length > 1) {
            await this.waitForLiveWsReady(liveWS, roomId, address);
          }
        } catch (error) {
          try {
            liveWS.close();
          } catch {
            // ignore close errors for failed attempts
          }
          throw error;
        }

        if (index > 0) {
          this.logger.warn(`房间 ${roomId} 已回退到备用 WebSocket 地址: ${address}`);
        }

        return {
          liveWS,
          awaitedOpen: !this.liveWsConnectionFactory && addresses.length > 1,
        };
      } catch (error) {
        lastError = error;
        if (index >= addresses.length - 1) {
          break;
        }

        this.logger.warn(`房间 ${roomId} WebSocket 地址连接失败，准备回退到下一个地址: ${address}`);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`房间 ${roomId} WebSocket 连接失败`);
  }

  private normalizeLiveWsAddresses(primaryAddress?: string, fallbackAddresses?: string[]): string[] {
    const normalized = [primaryAddress, ...(fallbackAddresses ?? [])]
      .filter((address): address is string => typeof address === 'string' && address.trim().length > 0)
      .map((address) => address.trim());

    return normalized.filter((address, index) => normalized.indexOf(address) === index);
  }

  private async waitForLiveWsReady(
    liveWS: LiveWsConnection,
    roomId: number,
    address: string
  ): Promise<void> {
    const target = liveWS as LiveWsConnection & {
      removeEventListener?: (type: string, listener: (event?: any) => void) => void;
    };

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timeoutHandle);
        target.removeEventListener?.('open', handleReady);
        target.removeEventListener?.('live', handleReady);
        target.removeEventListener?.('error', handleError);
        target.removeEventListener?.('close', handleClose);
      };
      const resolveOnce = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };
      const rejectOnce = (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const handleReady = () => resolveOnce();
      const handleError = (event?: any) => {
        rejectOnce(event?.error ?? new Error(`房间 ${roomId} WebSocket 地址连接失败: ${address}`));
      };
      const handleClose = (event?: any) => {
        const code = typeof event?.code === 'number' ? event.code : -1;
        const reason = typeof event?.reason === 'string' && event.reason
          ? `, reason=${event.reason}`
          : '';
        rejectOnce(new Error(`房间 ${roomId} WebSocket 地址连接已关闭: ${address} (code=${code}${reason})`));
      };
      const timeoutHandle = setTimeout(() => {
        rejectOnce(new Error(`房间 ${roomId} WebSocket 地址连接超时: ${address}`));
      }, LIVEWS_CONNECT_ATTEMPT_TIMEOUT_MS);

      liveWS.addEventListener('open', handleReady);
      liveWS.addEventListener('live', handleReady);
      liveWS.addEventListener('error', handleError);
      liveWS.addEventListener('close', handleClose);
    });
  }

  private readUidFromCookie(cookie?: string): number {
    if (!cookie) {
      return 0;
    }
    const uidText = readCookieValue(cookie, 'DedeUserID');
    if (uidText && /^[0-9]+$/.test(uidText)) {
      return Number(uidText);
    }
    return 0;
  }

  private readBuvidFromCookie(cookie?: string): string | undefined {
    if (!cookie) {
      return undefined;
    }
    return readCookieValue(cookie, 'buvid3')
      ?? readCookieValue(cookie, 'buvid4')
      ?? readCookieValue(cookie, 'buvid_fp');
  }

  private getPreferredCookie(): { source: CookieSource; value: string; } | null {
    return this.authManager.getPreferredCookie();
  }

  private getCurrentCredentialSignature(): string {
    const preferred = this.getPreferredCookie();
    if (!preferred?.value) {
      return '';
    }
    return `${preferred.source}:${normalizeCookieHeader(preferred.value)}`;
  }

  private extractRiskControlInfo(error: Error): { isGaiaChallenge: boolean; vVoucher: string } | null {
    if (error instanceof BilibiliRiskControlError) {
      return {
        isGaiaChallenge: error.isGaiaChallenge,
        vVoucher: error.vVoucher,
      };
    }

    const message = error.message || '';
    if (!/(^|[^0-9])-352([^0-9]|$)/.test(message)) {
      return null;
    }

    const voucherMatch = message.match(/vvoucher=(voucher_[^\s,)]+)/i);
    const vVoucher = voucherMatch?.[1] ?? '';
    return {
      isGaiaChallenge: vVoucher.length > 0,
      vVoucher,
    };
  }

  private applyRiskControlCooldown(
    riskInfo: { isGaiaChallenge: boolean; vVoucher: string },
    roomId: number,
    originalError: Error,
  ): Error {
    const credentialSignature = this.getCurrentCredentialSignature();
    if (credentialSignature !== this.riskControlCredentialSignature) {
      this.riskControlStrikeCount = 0;
      this.riskControlCredentialSignature = credentialSignature;
    }

    this.riskControlStrikeCount += 1;
    const backoffTable = riskInfo.isGaiaChallenge
      ? GAIA_RISK_CONTROL_BACKOFF_MS
      : GENERIC_RISK_CONTROL_BACKOFF_MS;
    const cooldownMs = backoffTable[Math.min(this.riskControlStrikeCount - 1, backoffTable.length - 1)]!;
    this.riskControlCooldownUntil = Date.now() + cooldownMs;
    this.holdingRoomCoordinator.rescheduleQueuedRoomConnect();

    const durationLabel = formatCooldownDuration(cooldownMs);
    this.logger.warn(
      `房间 ${roomId} 触发 B 站风控 (-352, gaia=${riskInfo.isGaiaChallenge ? 'yes' : 'no'}, strike=${this.riskControlStrikeCount})，暂停新建连接 ${durationLabel}`
    );
    return new Error(
      `${originalError.message}（已暂停新建直播间连接 ${durationLabel} 以防加重风控，更新 Cookie 或重新登录后将立即重试）`
    );
  }

  private clearRiskControlCooldown(reason?: string): void {
    const hadCooldown = this.riskControlCooldownUntil > 0 || this.riskControlStrikeCount > 0;
    this.riskControlCooldownUntil = 0;
    this.riskControlStrikeCount = 0;
    this.riskControlCredentialSignature = '';
    if (hadCooldown && reason) {
      this.logger.info(reason);
    }
  }

  /**
   * 返回当前生效的 Bilibili Cookie（优先 CookieCloud，否则本地扫码），用于客户端侧需要鉴权的请求（如拉取关注列表）。
   * 与核心连接弹幕所用的 Cookie 来源一致。
   */
  getActiveBiliCookie(): string {
    return this.authManager.getPreferredCookie()?.value ?? '';
  }

  /**
   * 设置LiveWS事件监听
   */
  private setupLiveWSEvents(liveWS: LiveWsConnection, roomId: number): void {
    const isCurrentConnection = (): boolean => this.connections.get(roomId)?.connection === liveWS;
    let heartbeatTimeout: ReturnType<typeof setTimeout>;
    const clearHeartbeatTimeout = () => clearTimeout(heartbeatTimeout);
    const refreshHeartbeatTimeout = () => {
      clearHeartbeatTimeout();
      heartbeatTimeout = setTimeout(() => {
        if (!isCurrentConnection()) {
          return;
        }
        this.logger.warn(`房间 ${roomId} WebSocket 心跳超时，重新建立连接`);
        liveWS.close();
      }, LIVEWS_HEARTBEAT_TIMEOUT_MS);
    };

    refreshHeartbeatTimeout();
    this.setupLiveWSLifecycleEvents(
      liveWS,
      roomId,
      isCurrentConnection,
      refreshHeartbeatTimeout,
      clearHeartbeatTimeout,
    );
    this.setupLiveWSMessageEvents(liveWS, roomId, isCurrentConnection);
  }

  private setupLiveWSLifecycleEvents(
    liveWS: LiveWsConnection,
    roomId: number,
    isCurrentConnection: () => boolean,
    refreshHeartbeatTimeout: () => void,
    clearHeartbeatTimeout: () => void,
  ): void {

    liveWS.addEventListener('open', () => {
      if (!isCurrentConnection()) {
        return;
      }
      refreshHeartbeatTimeout();
      this.logger.info(`房间 ${roomId} WebSocket连接已建立`);
    });

    liveWS.addEventListener('live', () => {
      if (!isCurrentConnection()) {
        return;
      }
      refreshHeartbeatTimeout();
      this.logger.debug(`房间 ${roomId} 已进入直播间`);
    });

    liveWS.addEventListener('heartbeat', ({ data }: any) => {
      if (!isCurrentConnection()) {
        return;
      }
      refreshHeartbeatTimeout();
      this.logger.debug(`房间 ${roomId} heartbeat`, data);

      // 给下一次心跳加上随机抖动 (Jitter ±2.5s)，打乱绝对机械的 30.000s 周期
      const baseLiveWS = liveWS as any;
      if (baseLiveWS.timeout && typeof baseLiveWS.heartbeat === 'function') {
        clearTimeout(baseLiveWS.timeout);
        const jitterMs = Math.floor((Math.random() - 0.5) * 5000); // -2500ms ~ +2500ms
        const nextInterval = Math.max(25_000, Math.min(35_000, 30_000 + jitterMs));
        baseLiveWS.timeout = setTimeout(() => {
          if (!isCurrentConnection()) return;
          try {
            baseLiveWS.heartbeat();
          } catch {
            // ignore
          }
        }, nextInterval);
      }
    });

    liveWS.addEventListener('close', (event: any) => {
      if (!isCurrentConnection()) {
        return;
      }
      clearHeartbeatTimeout();
      this.handleLiveWSClose(roomId, event);
    });

    liveWS.addEventListener('error', (event: any) => {
      if (!isCurrentConnection()) {
        return;
      }
      this.logger.error(`房间 ${roomId} WebSocket错误:`, event);
      const error = new Error(`房间 ${roomId} WebSocket错误`);
      this.recordError(error, { category: 'livews', code: 'LIVEWS_RUNTIME_ERROR', roomId, recoverable: true });
      this.emit('error', error, roomId);
    });
  }

  private handleLiveWSClose(roomId: number, event: any): void {
    const connectionInfo = this.connections.get(roomId);
    const code = typeof event?.code === 'number' ? event.code : -1;
    const reason = typeof event?.reason === 'string' ? event.reason : '';
    this.logger.warn(`房间 ${roomId} WebSocket连接已关闭 (code=${code}, reason=${reason || 'none'})`);
    this.connections.delete(roomId);
    this.emit('disconnected', roomId);
    this.statusManager?.refreshNow();
    this.reportHoldingRoomState('room-disconnected', { force: true });

    if (connectionInfo?.priority === 'server' && Date.now() - connectionInfo.connectedAt < 10_000) {
      this.holdingRoomCoordinator.removeHoldingRoom(roomId);
    }

    if (!this.isStopping && this.isRunning) {
      this.updateConnections();
    }
  }

  private setupLiveWSMessageEvents(
    liveWS: LiveWsConnection,
    roomId: number,
    isCurrentConnection: () => boolean,
  ): void {
    liveWS.addEventListener('msg', ({ data }: any) => {
      if (!isCurrentConnection()) {
        return;
      }
      this.ingestLiveMessage(roomId, data);
    });
  }

  /**
   * 解析消息为统一格式
   */
  private parseMessage(
    data: any,
    roomId: number,
    cmd?: string,
  ): DanmakuMessage {
    const actualCmd = cmd || data?.cmd || data?.msg?.cmd || 'UNKNOWN';

    return {
      roomId,
      cmd: actualCmd,
      data: data,
      timestamp: this.getEventTimestamp()
    };
  }

  private ingestLiveMessage(roomId: number, data: any): void {
    if (!this.isRunning || this.isStopping) {
      return;
    }

    const cmd = typeof data?.cmd === 'string'
      ? data.cmd
      : typeof data?.msg?.cmd === 'string'
        ? data.msg.cmd
        : 'UNKNOWN';
    this.recordLiveMessage(roomId, cmd, data);

    const connection = this.connections.get(roomId);
    const streamerUid = connection?.streamerUid ?? this.rememberStreamerUid(roomId);
    if (!streamerUid) {
      return;
    }

    const eventTsMs = this.getEventTimestamp();
    this.extractionChain = this.extractionChain.then(async () => {
      try {
        for (const extracted of await this.danmakuExtractor.extractAll(data, roomId, streamerUid, eventTsMs)) {
          this.messageQueue.enqueueExtractedEvent(extracted);
        }
      } catch (extractError) {
        this.logger.warn(`提取房间 ${roomId} 消息失败:`, extractError);
      }
    });
  }

  private recordLiveMessage(roomId: number, cmd: string, data: unknown): void {
    this.messageCount += 1;
    this.messageCmdCountMap[cmd] = (this.messageCmdCountMap[cmd] ?? 0) + 1;
    if (Number.isFinite(roomId) && roomId > 0) {
      const roomKey = String(Math.floor(roomId));
      this.roomMessageCountMap[roomKey] = (this.roomMessageCountMap[roomKey] ?? 0) + 1;
    }

    if (this.listenerCount('msg') === 0) {
      return;
    }
    this.emit('msg', this.parseMessage(data, roomId, cmd));
  }

  private rememberStreamerUid(roomId: number): number | null {
    const uid = this.resolveRoomStreamerUid(roomId);
    const connection = this.connections.get(roomId);
    if (connection && uid) {
      connection.streamerUid = uid;
    }
    return uid;
  }

  /**
   * 断开房间连接
   */
  private disconnectFromRoom(roomId: number): void {
    this.removeQueuedRoomConnect(roomId);
    const connectionInfo = this.connections.get(roomId);
    if (connectionInfo) {
      connectionInfo.connection.close();
      this.connections.delete(roomId);
      this.logger.info(`房间 ${roomId} 连接已断开`);
    }
  }

  /**
   * 获取当前连接的房间列表
   */
  getConnectedRooms(): number[] {
    return Array.from(this.connections.keys());
  }

  private isRoomStillDesired(roomId: number): boolean {
    return this.statusManager ? this.holdingRoomCoordinator.isRoomStillDesired(roomId) : true;
  }

  private findConnectionByResolvedRoomId(resolvedRoomId: number, excludeRoomId?: number): ConnectionInfo | undefined {
    if (!Number.isFinite(resolvedRoomId) || resolvedRoomId <= 0) {
      return undefined;
    }

    for (const connection of this.connections.values()) {
      if (connection.resolvedRoomId !== resolvedRoomId) {
        continue;
      }
      if (excludeRoomId !== undefined && connection.roomId === excludeRoomId) {
        continue;
      }
      return connection;
    }

    return undefined;
  }

  /**
   * 获取连接信息
   */
  getConnectionInfo(): { roomId: number; priority: string; connectedAt: number; }[] {
    return Array.from(this.connections.values()).map(info => ({
      roomId: info.roomId,
      priority: info.priority,
      connectedAt: info.connectedAt
    }));
  }

  getRecordingRoomIds(): number[] {
    return [...this.recordingRoomIds];
  }

  private resetMessageStats(): void {
    this.messageCount = 0;
    this.messageCmdCountMap = {};
    this.roomMessageCountMap = {};
  }

  /**
   * 获取客户端状态
   */
  getStatus() {
    const connectionInfo = this.getConnectionInfo();
    const streamerStatuses = this.statusManager?.getAllStatuses() ?? [];
    const authState = this.authManager.getState();
    const lastError = this.getActiveErrorText();

    return {
      clientId: this.clientId,
      isRunning: this.isRunning,
      connectedRooms: this.getConnectedRooms(),
      connectionInfo,
      runtimeConnected: this.runtimeConnection?.getConnectionState() ?? false,
      cookieValid: authState.hasUsableCookie,
      authState,
      streamerStatuses,
      holdingRooms: this.holdingRoomCoordinator.getHoldingRoomIds(),
      recordingRoomIds: [...this.recordingRoomIds],
      messageCount: this.messageCount,
      messageCmdCountMap: { ...this.messageCmdCountMap },
      roomMessageCountMap: { ...this.roomMessageCountMap },
      pendingMessageCount: this.messageQueue.getPendingCount(),
      recentErrors: this.recentErrors.map(item => ({ ...item })),
      lastRoomAssigned: this.holdingRoomCoordinator.getLastRoomAssigned(),
      holdingRoomShortfall: this.holdingRoomCoordinator.getHoldingRoomShortfall(),
      lastError,
      lastHeartbeat: this.runtimeConnection?.getConnectionState() ? Date.now() : 0,
      config: this.configManager.getConfig()
    };
  }

  clearRuntimeError(expectedError?: string | null): boolean {
    return this.clearActiveError({ expectedText: expectedError ?? undefined });
  }

  getControlState(): CoreControlStateSnapshot {
    return {
      userInfo: this.cloneUserInfo(this.userInfo),
      config: this.buildCoreControlConfigSnapshot(),
      recordings: this.cloneRecordingList(this.recordings),
      remoteClients: this.cloneRemoteClients(this.remoteClients),
      tags: this.buildCoreSyncTagSnapshot(),
    };
  }

  async refreshControlState(): Promise<CoreControlStateSnapshot> {
    return this.controlState.refreshControlState();
  }

  async refreshRuntimeControlState(): Promise<CoreControlStateSnapshot> {
    return this.controlState.refreshRuntimeControlState();
  }

  async refreshArchiveStats(): Promise<void> {
    await this.messageQueue.refreshArchiveStats();
    this.emit('statusChanged');
  }

  async refreshRecordingControlState(): Promise<CoreControlStateSnapshot> {
    return this.controlState.refreshRecordingControlState();
  }

  dispose(): void {
    this.controlState.stopControlSync();
    this.authManager.dispose();
  }

  updateLocalRuntimeConfig(updates: Pick<DanmakuConfig,
    'cookieCloudKey' | 'cookieCloudPassword' | 'cookieCloudHost' | 'cookieRefreshInterval' | 'capacityOverride'>,
  ): void {
    const previous = this.configManager.getConfig();
    this.configManager.updateConfig(updates);
    this.configManager.validate();
    const next = this.configManager.getConfig();

    const previousCookie = this.normalizeCookieRuntimeConfig(previous);
    const nextCookie = this.normalizeCookieRuntimeConfig(next);
    if (this.hasCookieConfigChanged(previousCookie, nextCookie)) {
      this.rebuildAuthManager(next);
    }

    if ((previous.capacityOverride ?? undefined) !== (next.capacityOverride ?? undefined) && this.isRunning) {
      this.reportHoldingRoomState('capacity-override-changed', { force: true });
    }
  }

  async refreshAuthState(options?: { force?: boolean; }): Promise<void> {
    await this.authManager.refreshState({ validateProfile: true, force: options?.force === true });
  }

  async syncCookieCloud(): Promise<void> {
    await this.authManager.syncCookieCloud();
  }

  startControlSync(): void {
    this.controlState.startControlSync();
  }

  stopControlSync(): void {
    this.controlState.stopControlSync();
  }

  async saveCoreConfig(config: CoreControlConfigDto): Promise<CoreControlStateSnapshot> {
    return this.controlState.saveCoreConfig(config);
  }

  async addRecording(uid: number): Promise<RecordingInfoDto> {
    return this.controlState.addRecording(uid);
  }

  async removeRecording(uid: number): Promise<void> {
    await this.controlState.removeRecording(uid);
  }

  async updateRecordingPublic(uid: number, isPublic: boolean): Promise<void> {
    await this.controlState.updateRecordingPublic(uid, isPublic);
  }



  private buildCoreControlConfigSnapshot(): CoreControlConfigDto {
    const config = this.configManager.getConfig();
    return {
      maxConnections: config.maxConnections,
      runtimeUrl: config.runtimeUrl,
      autoReconnect: config.autoReconnect,
      reconnectInterval: config.reconnectInterval,
      statusCheckInterval: config.statusCheckInterval,
      streamers: [],
      requestServerRooms: config.requestServerRooms ?? true,
      allowedAreas: [...(config.allowedAreas ?? [])],
      allowedParentAreas: [...(config.allowedParentAreas ?? [])],
      excludedServerRoomUserIds: [...(config.excludedServerRoomUserIds ?? [])],
    };
  }

  private buildCoreSyncTagSnapshot(): CoreSyncTagSnapshot {
    return {
      configTag: this.accountConfigTag,
      clientsTag: this.clientsTag,
      recordingTag: this.recordingTag,
    };
  }

  private cloneRemoteClients(remoteClients: CoreRuntimeStateDto[]): CoreRuntimeStateDto[] {
    const list = Array.isArray(remoteClients) ? remoteClients : [];
    return list.map(remote => ({
      ...remote,
      connectedRooms: Array.isArray(remote.connectedRooms) ? [...remote.connectedRooms] : [],
      connectionInfo: Array.isArray(remote.connectionInfo) ? remote.connectionInfo.map(info => ({ ...info })) : [],
      holdingRooms: Array.isArray(remote.holdingRooms) ? [...remote.holdingRooms] : [],
      holdingRoomShortfall: cloneHoldingRoomShortfall(remote.holdingRoomShortfall),
    }));
  }

  private cloneUserInfo(userInfo: UserInfo | null): UserInfo | null {
    if (!userInfo) {
      return null;
    }

    return {
      ...userInfo,
      bindedOAuth: [...userInfo.bindedOAuth],
    };
  }

  private cloneRecordingList(recordings: RecordingInfoDto[]): RecordingInfoDto[] {
    return recordings.map(item => ({
      ...item,
      channel: {
        ...item.channel,
        livingInfo: item.channel.livingInfo ? { ...item.channel.livingInfo } : null,
      },
      setting: { ...item.setting },
    }));
  }

  private emitControlStateChanged(): void {
    this.emit('controlStateChanged', this.getControlState());
  }

  private emitStatusChanged(): void {
    this.emit('statusChanged');
  }






  private ensureRuntimeConnection(): RuntimeConnection {
    if (!this.runtimeConnection) {
      throw new Error('Runtime连接尚未初始化');
    }
    return this.runtimeConnection;
  }

  private ensureAccountClient(): AccountApiClient {
    if (!this.accountClient) {
      throw new Error('账号中心客户端尚未初始化');
    }
    return this.accountClient;
  }

  private ensureStatusManager(): StreamerStatusManager {
    if (!this.statusManager) {
      throw new Error('状态管理器尚未初始化');
    }
    return this.statusManager;
  }

  private async prepareAccountConfig(): Promise<void> {
    if (!this.accountClient) {
      return;
    }

    this.logger.info('正在从账号中心加载核心配置...');
    const remoteConfig = await this.accountClient.getCoreConfig();
    await this.applyAccountConfigSnapshot(remoteConfig, this.accountClient.getCoreConfigTag());

    this.logger.info('正在从账号中心加载录制状态...');
    await this.controlState.refreshUserInfo();
    await this.controlState.refreshRecordingList(true);
  }

  private async ensureCookieReadyForStartup(): Promise<void> {
    if (this.liveWsConfigProvider) {
      return;
    }

    const authState = this.authManager.getState();
    const cookieCloudConfigured = authState.cookieCloud.configured;

    if (!cookieCloudConfigured && !this.authManager.hasAvailableCookie() && this.interactiveLoginProvider) {
      this.logger.info('未提供可用 Cookie，准备进入交互式扫码登录...');
      await this.runInteractiveLogin();
    }

    try {
      await this.authManager.ensureReadyForStartup();
    } catch (error) {
      if (!cookieCloudConfigured && this.interactiveLoginProvider) {
        this.logger.warn('本地 Cookie 已失效且无法续期，准备重新进入交互式扫码登录...');
        const loggedIn = await this.runInteractiveLogin();
        if (loggedIn) {
          await this.authManager.ensureReadyForStartup();
          this.emit('authStateChanged', this.authManager.getState());
          return;
        }
      }
      throw error;
    }

    this.emit('authStateChanged', this.authManager.getState());
  }

  private async runInteractiveLogin(): Promise<boolean> {
    if (!this.interactiveLoginProvider) {
      return false;
    }

    const raw = await this.interactiveLoginProvider();
    const credentials = this.normalizeInteractiveLoginResult(raw);
    if (!credentials) {
      return false;
    }

    await this.handleLocalAuthUpdated(credentials, { fromInteractiveLogin: true });
    await this.authManager.refreshState({ validateProfile: true, force: true, skipLocalRefresh: true });
    return true;
  }

  private normalizeInteractiveLoginResult(
    raw: string | LocalAuthCredentials | null | undefined,
  ): LocalAuthCredentials | null {
    if (typeof raw === 'string') {
      const cookie = raw.trim();
      return cookie ? { cookie, refreshToken: '' } : null;
    }
    if (raw && typeof raw === 'object') {
      const cookie = typeof raw.cookie === 'string' ? raw.cookie.trim() : '';
      const refreshToken = typeof raw.refreshToken === 'string' ? raw.refreshToken.trim() : '';
      return cookie ? { cookie, refreshToken } : null;
    }
    return null;
  }

  private isHoldingRoomRequestEnabled(config: DanmakuConfig = this.configManager.getConfig()): boolean {
    return (config.requestServerRooms ?? true) && Math.max(0, Math.floor(config.maxConnections)) > 0;
  }

  private clearHoldingRooms(): void {
    this.holdingRoomCoordinator.clearHoldingRooms();
  }


  private reportHoldingRoomState(
    reason: string = 'capacity-refresh',
    options?: { force?: boolean; }
  ): boolean {
    return this.holdingRoomCoordinator.reportHoldingRoomState(reason, options);
  }

  private updateControlSyncTags(tags: Partial<CoreSyncTagSnapshot>): void {
    if (tags.configTag !== undefined && tags.configTag !== null) {
      this.accountConfigTag = tags.configTag;
    }
    if (tags.clientsTag !== undefined && tags.clientsTag !== null) {
      this.clientsTag = tags.clientsTag;
    }
    if (tags.recordingTag !== undefined && tags.recordingTag !== null) {
      this.recordingTag = tags.recordingTag;
    }
  }

  private getEventTimestamp(): number {
    if (this.serverTime) {
      return Math.floor(this.serverTime.unixMs + performance.now() - this.serverTime.monotonicMs);
    }

    return Date.now();
  }

  private replaceUserInfo(userInfo: UserInfo | null): void {
    this.userInfo = this.cloneUserInfo(userInfo);
  }

  private replaceRemoteClients(remoteClients: CoreRuntimeStateDto[]): void {
    this.remoteClients = this.cloneRemoteClients(remoteClients);
  }

  private replaceRecordings(recordings: RecordingInfoDto[]): void {
    this.recordings = this.cloneRecordingList(recordings);
    this.recordingRoomIds = Array.from(new Set(this.recordings
      .map(item => Number(item.channel.roomId))
      .filter(roomId => Number.isFinite(roomId) && roomId > 0)
      .map(roomId => Math.floor(roomId))));
    this.statusManager?.updateRecordingRooms(this.recordingRoomIds);
  }

  private resolveRoomStreamerUid(roomId: number): number | null {
    const normalizedRoomId = Math.floor(Number(roomId));
    if (!Number.isFinite(normalizedRoomId) || normalizedRoomId <= 0) {
      return null;
    }

    const recordingStreamerUid = this.recordings.find(item => item.channel.roomId === normalizedRoomId)?.channel.uId;
    if (Number.isFinite(recordingStreamerUid) && Number(recordingStreamerUid) > 0) {
      return Math.floor(Number(recordingStreamerUid));
    }

    const statusStreamerUid = this.statusManager?.getStreamerStatus(normalizedRoomId)?.uId;
    return Number.isFinite(statusStreamerUid) && Number(statusStreamerUid) > 0
      ? Math.floor(Number(statusStreamerUid))
      : null;
  }

  private resetAccountConfigSyncState(): void {
    this.accountConfigTag = null;
    this.recordingRoomIds = [];
    this.statusManager?.updateRecordingRooms([]);
  }

  private applyRuntimeTunings(config: DanmakuConfig): void {
    this.logger.setLevel(normalizeLogLevel(config.logLevel, this.logger.getLevel()));
    this.messageQueue.applyRuntimeTunings(config);

    const errorLimit = Math.floor(config.errorHistoryLimit ?? 50);
    this.errorHistoryLimit = Math.max(ERROR_HISTORY_MIN_LIMIT, errorLimit);
    if (this.recentErrors.length > this.errorHistoryLimit) {
      this.recentErrors.splice(0, this.recentErrors.length - this.errorHistoryLimit);
    }
  }


  private async applyAccountConfigSnapshot(remoteConfig: CoreControlConfigDto, nextTag: string | null): Promise<void> {
    const previousConfig = this.configManager.getConfig();
    this.configManager.applyAccountConfig(remoteConfig);
    this.configManager.validate();
    const nextConfig = this.configManager.getConfig();
    this.accountConfigTag = nextTag;
    const hotConfigChanged = this.hasHotConfigChanges(previousConfig, nextConfig);

    if (!this.isRunning) {
      this.applyRuntimeTunings(nextConfig);
      if (hotConfigChanged) {
        this.initializeManagers();
      }
      this.emitControlStateChanged();
      return;
    }

    if (!hotConfigChanged) {
      this.emitControlStateChanged();
      return;
    }

    try {
      await this.applyHotConfigChanges(previousConfig, nextConfig);
      this.emitControlStateChanged();
    } catch (error) {
      const failedConfig = this.configManager.getConfig();
      this.configManager.updateConfig(previousConfig);
      this.applyRuntimeTunings(previousConfig);
      try {
        if (this.hasHotConfigChanges(failedConfig, previousConfig)) {
          await this.applyHotConfigChanges(failedConfig, previousConfig);
        }
      } catch (rollbackError) {
        this.recordError(rollbackError, { category: 'config', code: 'HOT_RELOAD_ROLLBACK_FAILED' });
        this.logger.error('配置热更新回滚失败', rollbackError);
      }
      throw error;
    }
  }

  private hasHotConfigChanges(previous: DanmakuConfig, next: DanmakuConfig): boolean {
    const previousCookie = this.normalizeCookieRuntimeConfig(previous);
    const nextCookie = this.normalizeCookieRuntimeConfig(next);
    const cookieConfigChanged = this.hasCookieConfigChanged(previousCookie, nextCookie);

    return previous.maxConnections !== next.maxConnections
      || previous.runtimeUrl !== next.runtimeUrl
      || previous.autoReconnect !== next.autoReconnect
      || previous.reconnectInterval !== next.reconnectInterval
      || previous.statusCheckInterval !== next.statusCheckInterval
      || cookieConfigChanged
      || previous.requestServerRooms !== next.requestServerRooms
      || !this.areNumberListsEqual(previous.excludedServerRoomUserIds, next.excludedServerRoomUserIds)
      || normalizeLogLevel(previous.logLevel, 'info') !== normalizeLogLevel(next.logLevel, 'info')
      || (previous.messageRetryBaseDelay ?? 1000) !== (next.messageRetryBaseDelay ?? 1000)
      || (previous.messageRetryMaxDelay ?? 30000) !== (next.messageRetryMaxDelay ?? 30000)
      || (previous.messageRetryMaxAttempts ?? 6) !== (next.messageRetryMaxAttempts ?? 6)
      || (previous.batchUploadSize ?? 2000) !== (next.batchUploadSize ?? 2000)
      || (previous.lockAcquireRetryCount ?? 4) !== (next.lockAcquireRetryCount ?? 4)
      || (previous.lockAcquireRetryDelay ?? 1200) !== (next.lockAcquireRetryDelay ?? 1200)
      || (previous.lockAcquireForceTakeover ?? false) !== (next.lockAcquireForceTakeover ?? false)
      || (previous.errorHistoryLimit ?? 50) !== (next.errorHistoryLimit ?? 50)
      || !this.areHeadersEqual(previous.runtimeHeaders, next.runtimeHeaders);
  }

  private async applyHotConfigChanges(previous: DanmakuConfig, next: DanmakuConfig): Promise<void> {
    this.applyRuntimeTunings(next);

    const statusManagerChanged = previous.statusCheckInterval !== next.statusCheckInterval
      || previous.runtimeUrl !== next.runtimeUrl;
    const runtimeChanged = previous.runtimeUrl !== next.runtimeUrl
      || previous.autoReconnect !== next.autoReconnect
      || previous.reconnectInterval !== next.reconnectInterval
      || !this.areHeadersEqual(previous.runtimeHeaders, next.runtimeHeaders);
    const previousCookie = this.normalizeCookieRuntimeConfig(previous);
    const nextCookie = this.normalizeCookieRuntimeConfig(next);
    const cookieChanged = this.hasCookieConfigChanged(previousCookie, nextCookie);
    const excludedServerRoomUserIdsChanged = !this.areNumberListsEqual(
      previous.excludedServerRoomUserIds,
      next.excludedServerRoomUserIds
    );

    if (cookieChanged) {
      this.rebuildAuthManager(next);
    }

    if (statusManagerChanged) {
      this.rebuildStatusManager(next);
    }

    if (runtimeChanged) {
      await this.rebuildRuntimeConnection(next);
    }

    if (
      statusManagerChanged
      || runtimeChanged
      || previous.maxConnections !== next.maxConnections
      || previous.requestServerRooms !== next.requestServerRooms
      || excludedServerRoomUserIdsChanged
    ) {
      this.updateConnections();
    }

    if (excludedServerRoomUserIdsChanged && this.isHoldingRoomRequestEnabled(next)) {
      this.reportHoldingRoomState('account-config-excluded-uids-changed', {
        force: true
      });
    }

    if (!this.isHoldingRoomRequestEnabled(next)) {
      this.clearHoldingRooms();
    }

    this.logger.info('账号配置热更新已应用', {
      runtimeChanged,
      statusManagerChanged,
      cookieChanged,
      maxConnections: next.maxConnections,
      reconnectInterval: next.reconnectInterval,
      statusCheckInterval: next.statusCheckInterval
    });
  }

  private rebuildAuthManager(config: DanmakuConfig): void {
    this.baseLocalCookieProvider = config.cookieProvider;
    this.baseLocalRefreshTokenProvider = config.refreshTokenProvider;
    this.onLocalAuthUpdated = config.onLocalAuthUpdated;
    this.interactiveLoginProvider = config.interactiveLoginProvider;
    this.authManager?.dispose();
    this.authManager = new AuthManager({
      localCookieProvider: () => this.readLocalCookie(),
      localRefreshTokenProvider: () => this.readLocalRefreshToken(),
      onLocalCredentialsRefreshed: async (credentials) => {
        await this.handleLocalAuthUpdated(credentials, { fromInteractiveLogin: false });
      },
      localRefreshCheckInterval: config.localCookieRefreshCheckInterval,
      cookieCloudKey: config.cookieCloudKey,
      cookieCloudPassword: config.cookieCloudPassword,
      cookieCloudHost: config.cookieCloudHost,
      cookieRefreshInterval: config.cookieRefreshInterval,
      fetchImpl: config.fetchImpl,
    });
    this.authManager.onStateChanged((state) => {
      if (this.riskControlCooldownUntil > 0) {
        const currentSignature = this.getCurrentCredentialSignature();
        if (currentSignature && currentSignature !== this.riskControlCredentialSignature) {
          this.clearRiskControlCooldown('检测到 B 站凭据已更新，解除风控冷却并恢复连接队列');
          this.holdingRoomCoordinator.rescheduleQueuedRoomConnect();
          if (this.isRunning && !this.isStopping) {
            this.updateConnections();
          }
        }
      }
      this.emit('authStateChanged', state);
      this.emit('cookieUpdated');
    });
    this.authManager.start();
    void this.authManager.refreshState({ validateProfile: true, force: true }).catch(() => undefined);
  }

  private rebuildLiveWsAuthApi(config: DanmakuConfig): void {
    this.bilibiliLiveWsAuthApi = new BilibiliLiveWsAuthApi(config.fetchImpl);
  }

  private ensureLiveSessionOutboxConfigured(): void {
    if (!this.configManager.getConfig().liveSessionOutbox) {
      throw new Error('未配置本地归档 outbox，无法启动弹幕录制');
    }
  }

  private readLocalCookie(): string {
    const ephemeralCookie = this.ephemeralLocalCookie.trim();
    if (ephemeralCookie) {
      return ephemeralCookie;
    }
    return this.baseLocalCookieProvider?.()?.trim() || '';
  }

  private readLocalRefreshToken(): string {
    if (this.ephemeralLocalCookie.trim()) {
      return this.ephemeralLocalRefreshToken.trim();
    }
    return this.baseLocalRefreshTokenProvider?.()?.trim() || '';
  }

  private async handleLocalAuthUpdated(
    credentials: LocalAuthCredentials,
    options: { fromInteractiveLogin: boolean },
  ): Promise<void> {
    const normalized: LocalAuthCredentials = {
      cookie: credentials.cookie.trim(),
      refreshToken: credentials.refreshToken.trim(),
    };

    if (options.fromInteractiveLogin || this.ephemeralLocalCookie.trim() || !this.baseLocalCookieProvider) {
      this.ephemeralLocalCookie = normalized.cookie;
      this.ephemeralLocalRefreshToken = normalized.refreshToken;
    }

    await this.onLocalAuthUpdated?.(normalized);

    if (!options.fromInteractiveLogin) {
      if (normalized.refreshToken) {
        this.logger.info('本地扫码登录 Cookie 已自动续期');
      } else {
        this.logger.warn('本地扫码登录 refresh_token 已失效，请重新扫码登录');
      }
    }
  }

  private rebuildStatusManager(config: DanmakuConfig): void {
    this.statusManager?.stop();
    this.statusManager = new StreamerStatusManager(
      config.statusCheckInterval,
      config.runtimeUrl,
      config.fetchImpl,
      this.logger.child('StatusManager')
    );
    this.statusManager.updateHoldingRooms(this.holdingRoomCoordinator.getHoldingRoomIds());
    this.statusManager.updateRecordingRooms(this.recordingRoomIds);
    this.setupStatusManagerEvents();
    if (this.isRunning && !this.isStopping) {
      this.statusManager.start();
    }
  }

  private async rebuildRuntimeConnection(config: DanmakuConfig): Promise<void> {
    if (this.runtimeConnection) {
      this.runtimeConnection.onConnected = undefined;
      this.runtimeConnection.onDisconnected = undefined;
      this.runtimeConnection.onReconnected = undefined;
      await this.runtimeConnection.disconnect();
    }

    // 唯一地址源切换，上传/同步/心跳/状态四处下次请求即生效。
    this.runtimeEndpoints.setRuntimeUrl(config.runtimeUrl);

    this.runtimeConnection = new RuntimeConnection(
      config.runtimeUrl,
      config.autoReconnect,
      config.reconnectInterval,
      this.buildRuntimeHeaders(config),
      this.logger.child('Runtime'),
      this.runtimeEndpoints,
      config.clientVersion,
    );
    this.setupRuntimeEvents();

    if (!this.isRunning || this.isStopping) {
      return;
    }

    const connected = await this.runtimeConnection.connect();
    if (!connected) {
      throw new Error(`配置热更新后无法连接 Runtime: ${this.runtimeConnection.getLastConnectError() ?? '未知原因'}`);
    }

    this.reportHoldingRoomState('runtime-rebuild', { force: true });
    this.updateConnections();
    this.messageQueue.scheduleMessageDispatch(0);
  }

  private normalizeCookieSecret(value?: string): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private normalizeCookieHost(host?: string): string {
    const fallback = 'https://cookie.danmakus.com';
    if (typeof host !== 'string') {
      return fallback;
    }
    const trimmed = host.trim();
    if (!trimmed) {
      return fallback;
    }
    return trimmed.replace(/\/+$/, '');
  }

  private normalizeCookieRuntimeConfig(config: DanmakuConfig): NormalizedCookieRuntimeConfig {
    const key = this.normalizeCookieSecret(config.cookieCloudKey);
    const password = this.normalizeCookieSecret(config.cookieCloudPassword);
    const refreshRaw = Number(config.cookieRefreshInterval ?? 3600);
    const refreshInterval = Number.isFinite(refreshRaw) && refreshRaw > 0
      ? Math.max(60, Math.floor(refreshRaw))
      : 3600;
    return {
      enabled: !!(key && password),
      key,
      password,
      host: this.normalizeCookieHost(config.cookieCloudHost),
      refreshInterval
    };
  }

  private hasCookieConfigChanged(
    previous: NormalizedCookieRuntimeConfig,
    next: NormalizedCookieRuntimeConfig
  ): boolean {
    if (previous.enabled !== next.enabled) {
      return true;
    }
    if (!next.enabled) {
      return false;
    }

    return previous.key !== next.key
      || previous.password !== next.password
      || previous.host !== next.host
      || previous.refreshInterval !== next.refreshInterval;
  }

  private areHeadersEqual(
    left?: Record<string, string>,
    right?: Record<string, string>
  ): boolean {
    if (!left && !right) {
      return true;
    }
    if (!left || !right) {
      return false;
    }

    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }

    return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
  }

  private buildRuntimeHeaders(config: DanmakuConfig): Record<string, string> | undefined {
    const headers = { ...(config.runtimeHeaders ?? {}) };
    const token = typeof config.accountToken === 'string' ? config.accountToken.trim() : '';
    const clientId = typeof this.clientId === 'string' ? this.clientId.trim() : '';

    if (!headers.Token && token) {
      headers.Token = token;
    }

    if (!headers.ClientId && clientId) {
      headers.ClientId = clientId;
    }

    return Object.keys(headers).length > 0 ? headers : undefined;
  }
  private areRoomIdsEqual(left: number[], right: number[]): boolean {
    if (left.length !== right.length) {
      return false;
    }

    return left.every((roomId, index) => roomId === right[index]);
  }

  private areNumberListsEqual(left?: number[] | null, right?: number[] | null): boolean {
    const lhs = Array.isArray(left) ? left : [];
    const rhs = Array.isArray(right) ? right : [];
    if (lhs.length !== rhs.length) {
      return false;
    }

    return lhs.every((value, index) => value === rhs[index]);
  }

  private recordError(error: unknown, context?: ClientErrorContext): void {
    const message = this.getErrorMessage(error);
    const category = context?.category ?? 'unknown';
    const code = context?.code ?? this.defaultErrorCodeByCategory(category);
    const recoverable = context?.recoverable ?? false;
    const roomId = context?.roomId;
    const record: ClientErrorRecord = {
      timestamp: Date.now(),
      category,
      code,
      message,
      recoverable,
      ...(typeof roomId === 'number' ? { roomId } : {})
    };
    this.activeError = record;

    this.recentErrors.push(record);
    if (this.recentErrors.length > this.errorHistoryLimit) {
      this.recentErrors.splice(0, this.recentErrors.length - this.errorHistoryLimit);
    }
  }

  private getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    if (typeof error === 'string') {
      return error;
    }
    return JSON.stringify(error);
  }

  private getActiveErrorRecord(now: number = Date.now()): ClientErrorRecord | null {
    if (this.activeError === null) {
      return null;
    }

    if (this.activeError.timestamp + ACTIVE_RUNTIME_ERROR_RETENTION_MS > now) {
      return this.activeError;
    }

    this.activeError = null;
    return null;
  }

  private getActiveErrorText(now: number = Date.now()): string | undefined {
    const record = this.getActiveErrorRecord(now);
    if (record === null) {
      return undefined;
    }

    return `[${record.code}] ${record.message}`;
  }

  private clearActiveError(options?: { codes?: string[]; expectedText?: string; }): boolean {
    const record = this.getActiveErrorRecord();
    if (record === null) {
      return false;
    }

    if (options?.codes && !options.codes.includes(record.code)) {
      return false;
    }

    const currentText = `[${record.code}] ${record.message}`;
    if (options?.expectedText && currentText !== options.expectedText) {
      return false;
    }

    this.activeError = null;
    return true;
  }

  private defaultErrorCodeByCategory(category: ErrorCategory): string {
    switch (category) {
      case 'network':
        return 'NETWORK_ERROR';
      case 'runtime':
        return 'RUNTIME_ERROR';
      case 'runtime-sync':
        return 'RUNTIME_SYNC_ERROR';
      case 'livews':
        return 'LIVEWS_ERROR';
      case 'config':
        return 'CONFIG_ERROR';
      case 'queue':
        return 'QUEUE_ERROR';
      case 'lock':
        return 'LOCK_ERROR';
      default:
        return 'UNKNOWN_ERROR';
    }
  }

  override emit<K extends keyof DanmakuClientEvents>(
    event: K,
    ...args: Parameters<DanmakuClientEvents[K]>
  ): boolean;
  override emit(event: string, message: DanmakuMessage): boolean;
  override emit(event: any, ...args: any[]): boolean {
    return super.emit(event, ...args);
  }
}



