export {};

interface RelayEnv {
  GROUPS: DurableObjectNamespace;
  ADMISSION: DurableObjectNamespace;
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
