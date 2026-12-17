/**
 * Public Nym node directory check: is the exit address a destination saw a registered Nym node?
 *
 * The directory is public data from `validator.nymtech.net`, the same API the Nym client already
 * contacts during tunnel setup. The IP being checked is never copied into the result or into an
 * error message, so a result can be published as-is.
 */

export const NYM_DESCRIBED_NODES_URL =
  'https://validator.nymtech.net/api/v2/nym-nodes/described?page=0';
const DIRECTORY_TIMEOUT_MS = 20_000;

export interface NymExitNodeMatch {
  matched: boolean;
  checkedAt: string;
  totalNodesChecked: number;
  nodeId?: number;
  hostname?: string | null;
  location?: string | null;
  ed25519Key?: string | null;
  exitIpr?: boolean;
  exitNr?: boolean;
  error?: string;
}

interface DescribedNode {
  node_id?: unknown;
  description?: {
    host_information?: {
      ip_address?: unknown;
      hostname?: unknown;
      keys?: { ed25519?: unknown };
    };
    declared_role?: { exit_ipr?: unknown; exit_nr?: unknown };
    auxiliary_details?: { location?: unknown };
  };
}

/** Lowercase, strip IPv6 brackets and the IPv4-mapped IPv6 prefix. */
function normalizeIp(value: string): string {
  const ip = value.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip.slice('::ffff:'.length) : ip;
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export function matchNymExitNodeFromPayload(ip: string, payload: unknown): NymExitNodeMatch {
  const checkedAt = new Date().toISOString();
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) {
    return {
      matched: false,
      checkedAt,
      totalNodesChecked: 0,
      error: 'Nym directory response has no data array',
    };
  }

  const target = normalizeIp(String(ip));
  for (const node of data as DescribedNode[]) {
    const host = node?.description?.host_information;
    const addresses = Array.isArray(host?.ip_address) ? host.ip_address : [];
    const hit = addresses.some((value) => typeof value === 'string' && normalizeIp(value) === target);
    if (!hit) continue;
    const role = node.description?.declared_role;
    return {
      matched: true,
      checkedAt,
      totalNodesChecked: data.length,
      ...(typeof node.node_id === 'number' ? { nodeId: node.node_id } : {}),
      hostname: stringOrNull(host?.hostname),
      location: stringOrNull(node.description?.auxiliary_details?.location),
      ed25519Key: stringOrNull(host?.keys?.ed25519),
      exitIpr: Boolean(role?.exit_ipr),
      exitNr: Boolean(role?.exit_nr),
    };
  }
  return { matched: false, checkedAt, totalNodesChecked: data.length };
}

/** Fetch the described-nodes JSON. Throws on network, HTTP or JSON errors. */
export async function fetchNymDescribedNodes(
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<unknown> {
  const response = await fetchImpl(NYM_DESCRIBED_NODES_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Nym directory returned HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error('Nym directory returned a non-JSON body');
  }
}

export async function lookupNymExitNode(
  ip: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<NymExitNodeMatch> {
  try {
    return matchNymExitNodeFromPayload(ip, await fetchNymDescribedNodes(fetchImpl));
  } catch (error) {
    return {
      matched: false,
      checkedAt: new Date().toISOString(),
      totalNodesChecked: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
