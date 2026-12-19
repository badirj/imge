// imge SDK for TypeScript: record agent runs that do not go through the imge MCP proxy.
export { Trace, createTrace, type TraceOptions } from './trace.js';
export { instrumentPage, type InstrumentOptions } from './playwright.js';
export { instrumentStagehand, recordStagehandModel, stagehandLogger, stagehandVersion, type StagehandLike, type StagehandOptions } from './stagehand.js';
export { CdpAttachment, type CdpAttachOptions } from '../cdp/attach.js';
export { TraceWriter } from '../trace/writer.js';
export { TraceEvent, TRACE_VERSION, parseTraceLine } from '../trace/schema.js';
export type { DataOf, TraceEventType, TraceMessage, TraceUsage, TraceCost, TraceSource } from '../trace/schema.js';
export { profileTrace, type SessionProfile, type PriceTable } from '../trace/profile.js';
export { readTrace, listSessions } from '../storage.js';
export { recordProviderSession, createProvider, PROVIDERS, type RecordOptions, type ProviderName } from '../providers/session.js';
export { BrowserbaseProvider } from '../providers/browserbase.js';
export { KernelProvider } from '../providers/kernel.js';
export { BrowserUseCloudProvider } from '../providers/browser-use-cloud.js';
export { OtlpReceiver } from '../providers/otlp.js';
export { parsePlaylist, downloadFmp4 } from '../providers/hls.js';
export { UnsupportedCapability, type BrowserProvider, type Capability, type SessionMetadata, type RecordingRef, type LiveView } from '../providers/types.js';
