import { readerFailureDiagnostic, type ReaderDiagnostic } from "./reader-diagnostics";

import { isAcquisitionDenied, TRANSIENT_ACQUISITION_FAILURES } from "./article-acquisition-policy";
export { MAX_ACQUISITION_ATTEMPTS, TRANSIENT_ACQUISITION_FAILURES, acquisitionRetryAt } from "./article-acquisition-policy";

function diagnosticCode(diagnostic: ReaderDiagnostic): string {
  return diagnostic.status === undefined ? diagnostic.reason : `http_${diagnostic.status}`;
}

export function acquisitionFailure(error: unknown): string {
  return diagnosticCode(readerFailureDiagnostic("static", error));
}

/** A readable Feed must not erase why the original was unavailable. */
export function fallbackAcquisitionFailure(diagnostics: ReaderDiagnostic[]): string {
  const original = diagnostics.filter(diagnostic => diagnostic.stage !== "feed");
  const denied = original.find(diagnostic => isAcquisitionDenied(diagnosticCode(diagnostic)));
  const transient = original.find(diagnostic => TRANSIENT_ACQUISITION_FAILURES.includes(diagnosticCode(diagnostic) as typeof TRANSIENT_ACQUISITION_FAILURES[number]));
  return denied ? diagnosticCode(denied)
    : transient ? diagnosticCode(transient) : original.length ? diagnosticCode(original[0]) : "feed_only";
}
