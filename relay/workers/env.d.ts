import type { DurableObject } from "cloudflare:workers";

declare class AdmissionObject extends DurableObject {
  count(): Promise<number>;
}

interface RelayEnv {
  GROUPS: DurableObjectNamespace;
  ADMISSION: DurableObjectNamespace<AdmissionObject>;
  ENDPOINTS: DurableObjectNamespace;
  CHANNELS: DurableObjectNamespace;
}

declare global {
  namespace Cloudflare {
    interface Env extends RelayEnv {}
    interface GlobalProps {
      mainModule: { default: { fetch(req: Request | string, init?: RequestInit): Promise<Response> } };
      durableNamespaces: "RelayGroup" | "RelayAdmission" | "RemoteEndpoint" | "RelayChannel";
    }
  }
}
