export type VercelEdgeFetchOptions = {
  baseFetch?: typeof fetch;
  ipv4Fetch?: (
    input: string | URL | Request,
    init: RequestInit | undefined,
    ipv4: string,
  ) => Promise<Response>;
  resolveEdgeIps?: () => Promise<string[]>;
  edgeIpv4?: string;
};

export function isVercelPreviewHostname(hostname: string): boolean;

export function resolveVercelEdgeIpv4s(
  resolve4?: (hostname: string) => Promise<string[]>,
  edgeHosts?: readonly string[],
): Promise<string[]>;

export function httpsFetchViaIpv4(
  input: string | URL | Request,
  init: RequestInit | undefined,
  ipv4: string,
): Promise<Response>;

export function createVercelEdgeFetch(options?: VercelEdgeFetchOptions): typeof fetch;
