// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

export * from "./types.ts";
export {
  bytesToHex,
  getCryptoAdapter,
  randomUuid,
  resetCryptoAdapter,
  setCryptoAdapter,
  timingSafeEqualBytes,
  utf8ByteLength,
  utf8Bytes,
  webCryptoAdapter,
} from "./crypto.ts";
export type { CryptoAdapter } from "./crypto.ts";
export {
  canonicalJson,
  computeDocumentDigest,
  computeDocumentPreimage,
  computeNodeShapes,
  computeSuspensionDigest,
  redactString,
  redactValue,
  sha256Digest,
  sha256ValueDigest,
  signSuspensionHmac,
  verifySuspensionHmac,
} from "./digest.ts";
export { evalJsonLogic, evalPredicate, JSONLOGIC_OPERATORS, JsonLogicError } from "./jsonlogic.ts";
export { assertValidHumanChannels, effectiveHostTrust, mergeCatalogRegistry, validateAndPlan, validateFlow } from "./validate.ts";
export type { ValidateOptions } from "./validate.ts";
export {
  chainTraceEvents,
  computeEventPreimage,
  computeTracePreimage,
  finalizeTrace,
  stripEventDigest,
  stripEventDigests,
  verifyTrace,
} from "./trace.ts";
export type { VerifyTraceResult } from "./trace.ts";
export { createCatalog, replayFlow, resumeFlow, runFlow, SUSPENSION_ID_PATTERN, verifyAccounting } from "./engine.ts";
export type { ReplayResult } from "./engine.ts";
export { flowToMermaid } from "./mermaid.ts";
export {
  BodyBuilder,
  checkContractDrift,
  defineBody,
  defineFlow,
  FlowBuilder,
  formatFlowJson,
} from "./builder.ts";
export type {
  AwaitStepOptions,
  CallStepOptions,
  CheckContractDriftOptions,
  ContractDriftResult,
  DefineFlowOptions,
  ExprStepOptions,
  ForEachStepOptions,
  HostInputsFor,
  HostStepOptions,
  RepeatStepOptions,
} from "./builder.ts";
