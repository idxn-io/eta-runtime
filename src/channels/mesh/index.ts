/**
 * src/channels/mesh/index.ts
 *
 * Public API for Eta Mesh channel plugins.
 */

export { MeshHubPlugin } from './hub.js';
export { MeshSpokePlugin } from './spoke.js';
export type { MeshTaskHandler, MeshStreamTaskHandler } from './spoke.js';
export { MeshMessageEvent, MeshPeerEvent } from './events.js';
export { createMeshTools } from './tools.js';
export { isTaskMessage, listAllows, checkTaskRoute, TASK_MESSAGE_TYPES } from './acl.js';
export type { TaskPolicy, TaskRouteDecision } from './acl.js';
export { createServiceHandlers, createVoiceboxHandler } from './service-handler.js';
export type { ServiceHandler, ServiceResult } from './service-handler.js';
export { TaskRegistry } from './task-registry.js';
export type { TaskHandler, TaskResult } from './task-registry.js';
export { generateKeyPair, loadOrGenerateKeyPair, signChallenge, verifyChallenge, generateChallenge } from './crypto.js';
export type { MeshKeyPair } from './crypto.js';
export { createStreamServer, type StreamServer } from './stream-server.js';
export { connectToStream, type StreamConnection } from './stream-client.js';
export type { StreamFrame, StreamControlFrame, StreamTextFrame } from './stream-server.js';
export { serveBinaryPayloads, receiveBinaryPayloads } from './binary-transfer.js';
export type { BinaryTransferOffer, BinaryTransferResult } from './binary-transfer.js';
export type {
  MeshHubConfig,
  MeshSpokeConfig,
  MeshMessage,
  MeshMessageType,
  MeshActions,
  PeerInfo,
  TaskRequestPayload,
  TaskAcceptPayload,
  TaskProgressPayload,
  TaskCompletePayload,
  TaskFailedPayload,
  StreamOfferPayload,
  InferenceRequestPayload,
  InferenceResultPayload,
  FileOfferPayload,
  FileAcceptPayload,
  FileReadyPayload,
  MeshServiceConfig,
  TrustedPeer,
} from './types.js';
