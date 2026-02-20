/**
 * src/channels/mesh/index.ts
 *
 * Public API for Eta Mesh channel plugins.
 */

export { MeshHubPlugin } from './hub.js';
export { MeshSpokePlugin } from './spoke.js';
export type { MeshTaskHandler } from './spoke.js';
export { MeshMessageEvent, MeshPeerEvent } from './events.js';
export { createMeshTools } from './tools.js';
export { createServiceHandlers, createVoiceboxHandler } from './service-handler.js';
export type { ServiceHandler, ServiceResult } from './service-handler.js';
export { generateKeyPair, loadOrGenerateKeyPair, signChallenge, verifyChallenge, generateChallenge } from './crypto.js';
export type { MeshKeyPair } from './crypto.js';
export type {
  MeshHubConfig,
  MeshSpokeConfig,
  MeshMessage,
  MeshMessageType,
  MeshActions,
  PeerInfo,
  TaskRequestPayload,
  TaskProgressPayload,
  TaskCompletePayload,
  TaskFailedPayload,
  InferenceRequestPayload,
  InferenceResultPayload,
  FileOfferPayload,
  FileAcceptPayload,
  FileReadyPayload,
  MeshServiceConfig,
} from './types.js';
