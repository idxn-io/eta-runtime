/**
 * src/channels/mesh/types.ts
 *
 * Type definitions for Eta Mesh — cross-instance agent communication.
 *
 * The mesh connects multiple Eta instances over WebSocket (typically
 * on a WireGuard VPN). One instance runs as a hub (server), others
 * connect as spokes (clients).
 *
 * Messages are structured typed envelopes — not chat. Each message type
 * has a well-defined payload schema. The mesh does NOT carry inference
 * traffic through the channel plugin's normal message flow; instead,
 * it exposes a `MeshActions` interface that tools and modules can call.
 */

// ─── Mesh Message Types ────────────────────────────────────────────────────────

export type MeshMessageType =
  // Lifecycle / Auth
  | 'auth.challenge'
  | 'auth.response'
  | 'auth.ok'
  | 'auth.fail'
  | 'peer.register'
  | 'peer.registered'
  | 'peer.denied'
  | 'ping'
  | 'pong'
  | 'status'
  // Task delegation
  | 'task.request'
  | 'task.accept'
  | 'task.reject'
  | 'task.progress'
  | 'task.complete'
  | 'task.failed'
  // Remote inference
  | 'inference.request'
  | 'inference.stream'
  | 'inference.result'
  // File transfer coordination
  | 'file.offer'
  | 'file.accept'
  | 'file.reject'
  | 'file.ready'
  // Streaming
  | 'stream.offer'
  // Chat relay (bot-to-bot group chat bridging)
  | 'chat.relay'
  | 'chat.typing'
  // Tripartite deliberation
  | 'deliberation.start'
  | 'deliberation.ideate'
  | 'deliberation.refine'
  | 'deliberation.arbitrate';

// ─── Mesh Message Envelope ─────────────────────────────────────────────────────

export interface MeshMessage {
  /** Unique message ID (UUID) */
  id: string;
  /** Message type — determines payload shape */
  type: MeshMessageType;
  /** Sender peer ID */
  from: string;
  /** Recipient peer ID, or '*' for broadcast */
  to: string;
  /** Unix timestamp (ms) */
  timestamp: number;
  /** Type-specific payload */
  payload: Record<string, unknown>;
  /** ID of message this replies to (for request/response flows) */
  replyTo?: string;
}

// ─── Peer Status ───────────────────────────────────────────────────────────────

export interface PeerInfo {
  id: string;
  capabilities: string[];
  connectedAt: number;
  lastSeen: number;
  latencyMs?: number;
}

// ─── Task Payloads ─────────────────────────────────────────────────────────────

export interface TaskRequestPayload {
  taskId: string;
  taskType: string;
  description: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
}

export interface TaskProgressPayload {
  taskId: string;
  progress: number; // 0-1
  message: string;
}

export interface TaskCompletePayload {
  taskId: string;
  result: unknown;
  durationMs: number;
}

export interface TaskFailedPayload {
  taskId: string;
  error: string;
  durationMs: number;
}

// ─── Streaming Payloads ────────────────────────────────────────────────────────

export interface StreamOfferPayload {
  /** Unique stream identifier */
  streamId: string;
  /** Links back to the task.request that initiated this */
  taskId: string;
  /** WebSocket URL, e.g. "ws://10.0.0.2:9801/stream/{streamId}" */
  endpoint: string;
  /** Stream protocol: 'audio-pcm', 'audio-opus', 'text-chunks', 'raw' */
  protocol: string;
  /** Codec info, sample rate, channels, etc. */
  metadata?: Record<string, unknown>;
}

export interface TaskAcceptPayload {
  taskId: string;
  /** Present if the task involves streaming */
  stream?: StreamOfferPayload;
}

// ─── Inference Payloads ────────────────────────────────────────────────────────

export interface InferenceRequestPayload {
  model: string;
  systemPrompt?: string;
  messages: Array<{ role: string; content: string }>;
  maxTokens?: number;
  temperature?: number;
}

export interface InferenceResultPayload {
  content: string;
  usage?: { inputTokens: number; outputTokens: number };
  model: string;
  durationMs: number;
}

// ─── File Transfer Payloads ────────────────────────────────────────────────────

export interface FileOfferPayload {
  fileId: string;
  filename: string;
  size: number;
  sha256: string;
  /** SCP command hint for the receiver */
  scpSource?: string;
}

export interface FileAcceptPayload {
  fileId: string;
  /** Destination path for SCP */
  scpDest: string;
}

export interface FileReadyPayload {
  fileId: string;
  localPath: string;
  verified: boolean;
}

// ─── Auth Payloads ─────────────────────────────────────────────────────────────

/**
 * Step 1: Hub sends a challenge to the connecting spoke.
 */
export interface AuthChallengePayload {
  challenge: string;
}

/**
 * Step 2: Spoke responds with its identity and signed challenge.
 */
export interface AuthResponsePayload {
  peerId: string;
  /** Base64 Ed25519 public key (32 bytes raw) */
  publicKey: string;
  /** Base64 signature of the challenge string */
  signature: string;
  capabilities: string[];
}

/**
 * Step 3: Hub confirms or denies.
 */
export interface AuthOkPayload {
  assignedPeerId: string;
}

export interface AuthFailPayload {
  reason: string;
}

/**
 * Peer registration request (spoke → hub, for unknown peers).
 * Hub operator must approve before the peer can authenticate.
 */
export interface PeerRegisterPayload {
  peerId: string;
  publicKey: string;
  capabilities: string[];
  /** Human-readable description (e.g. "RunPod A40 worker") */
  description?: string;
}

// Legacy compat — remove after migration
export interface AuthPayload {
  peerId: string;
  secret: string;
  capabilities: string[];
}

// ─── Config Types ──────────────────────────────────────────────────────────────

// ─── Trusted Peer Entry ────────────────────────────────────────────────────────

export interface TrustedPeer {
  /** Base64-encoded Ed25519 public key */
  publicKey: string;
  /** Allowed capabilities for this peer */
  capabilities?: string[];
  /** Human-readable label */
  description?: string;
  /** When the peer was approved (ISO timestamp) */
  approvedAt?: string;
  /**
   * Peer IDs allowed to send this peer work (task.request, streaming tasks,
   * inference.request). Enforced by the hub when relaying and when the hub
   * itself sends tasks. Absent = unrestricted (legacy). [] = nobody. '*' = anyone.
   */
  acceptTasksFrom?: string[];
  /**
   * Peer IDs this peer may send work to (including the hub's own peerId).
   * Absent = unrestricted (legacy). [] = nobody. '*' = anyone.
   */
  sendTasksTo?: string[];
}

// ─── Pending Registration ──────────────────────────────────────────────────────

export interface PendingRegistration {
  peerId: string;
  publicKey: string;
  capabilities: string[];
  description?: string;
  requestedAt: number;
  remoteAddress: string;
}

// ─── Config Types ──────────────────────────────────────────────────────────────

export interface MeshHubConfig {
  type: 'mesh-hub';
  enabled?: boolean;
  /** Port for WebSocket server */
  port: number;
  /** Bind address — should be WireGuard interface IP */
  bindAddress: string;
  /** Path to hub's Ed25519 private key (generates if missing) */
  keyPath: string;
  /** Local peer ID */
  peerId: string;
  /**
   * Trusted peers — keyed by peer ID.
   * Only peers in this map can authenticate.
   * Populated by operator approval or mesh_approve_peer tool.
   */
  trustedPeers: Record<string, TrustedPeer>;
  /** Path to persist trusted peers (JSON file, auto-saved on changes) */
  trustedPeersPath?: string;
  /** Allow unknown peers to request registration (default true) */
  allowRegistration?: boolean;
  /**
   * Peer IDs allowed to send tasks to the hub itself.
   * Absent = unrestricted (legacy). [] = nobody. '*' = anyone.
   */
  acceptTasksFrom?: string[];
}

/**
 * A local service that the spoke can proxy task requests to.
 * The spoke's task handler routes matching taskTypes to the service's HTTP API.
 */
export interface MeshServiceConfig {
  /** Service identifier (e.g. 'voicebox') */
  id: string;
  /** Base URL of the local HTTP API */
  baseUrl: string;
  /** Task types this service handles (e.g. ['tts', 'stt', 'voice-profiles']) */
  taskTypes: string[];
}

export interface MeshSpokeConfig {
  type: 'mesh-spoke';
  enabled?: boolean;
  /** Hub WebSocket URL */
  hubUrl: string;
  /** This instance's peer ID */
  peerId: string;
  /** Path to spoke's Ed25519 private key (generates if missing) */
  keyPath: string;
  /** Hub's public key (base64) — spoke verifies hub identity */
  hubPublicKey?: string;
  /** Capabilities this instance offers */
  capabilities: string[];
  /** Reconnect interval in ms (default 5000) */
  reconnectIntervalMs?: number;
  /** Local services this spoke can proxy to */
  services?: MeshServiceConfig[];
  /**
   * This spoke's reachable IP address (for binary transfer endpoints).
   * Should be the WireGuard VPN address so the hub can connect back.
   * If not set, falls back to the WebSocket connection's local address.
   */
  advertiseAddress?: string;
  /**
   * Peer IDs this spoke accepts work (task.request, streaming tasks,
   * inference.request) from. Others get a task.failed reply with rejected: true.
   * Absent = unrestricted (legacy). [] = nobody. '*' = anyone.
   */
  acceptTasksFrom?: string[];
}

// ─── MeshActions ───────────────────────────────────────────────────────────────

/**
 * Proactive interface for mesh communication.
 * Tools, modules, and the runtime can call these methods to send
 * structured messages to peers.
 */
export interface MeshActions {
  /** Send a typed message to a specific peer or broadcast */
  send(msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>): Promise<void>;

  /** Send a message and wait for a reply (with timeout) */
  request(
    msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>,
    timeoutMs?: number,
  ): Promise<MeshMessage>;

  /** Get connected peer info */
  peers(): PeerInfo[];

  /** Check if a specific peer is connected */
  isConnected(peerId: string): boolean;
}
