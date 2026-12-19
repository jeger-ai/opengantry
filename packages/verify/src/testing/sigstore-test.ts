// MSN-0450 (#400 S3.2c, A3.5): the Sigstore test layer. Test layers live under testing/ only, and no package ships them.
import { Layer } from "effect";
import { SigstoreApi, type SigstoreCalls, sigstoreOver } from "../keyless.js";

/** SigstoreApi over a stand-in for the `sigstore` package. */
export function SigstoreTest(calls: SigstoreCalls): Layer.Layer<SigstoreApi> {
  return Layer.succeed(SigstoreApi, sigstoreOver(() => Promise.resolve(calls)));
}
