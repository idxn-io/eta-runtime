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
  // Lifecycle
  | 'auth'
  | 'auth.ok'
  | 'auth.fail'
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

export interface AuthPayload {
  peerId: string;
  secret: string;
  capabilities: string[];
}

export interface AuthOkPayload {
  assignedPeerId: string;
}

export interface AuthFailPayload {
  reason: string;
}

// ─── Config Types ──────────────────────────────────────────────────────────────

export interface MeshHubConfig {
  type: 'mesh-hub';
  enabled?: boolean;
  /** Port for WebSocket server */
  port: number;
  /** Bind address — should be WireGuard interface IP */
  bindAddress: string;
  /** Shared secret for authentication */
  secret: string;
  /** Local peer ID */
  peerId: string;
  /** Known peers and their allowed capabilities */
  peers?: Record<string, { allowedCapabilities?: string[] }>;
}

export interface MeshSpokeConfig {
  type: 'mesh-spoke';
  enabled?: boolean;
  /** Hub WebSocket URL */
  hubUrl: string;
  /** This instance's peer ID */
  peerId: string;
  /** Shared secret */
  secret: string;
  /** Capabilities this instance offers */
  capabilities: string[];
  /** Reconnect interval in ms (default 5000) */
  reconnectIntervalMs?: number;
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
