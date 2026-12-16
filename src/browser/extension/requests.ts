import { formatEther, isAddress, zeroAddress, type Address, type Hex } from 'viem';

export function signingText(params: unknown[], address: Address) {
  const [payload, from] = params;
  if (params.length !== 2 || typeof from !== 'string' || from.toLowerCase() !== address.toLowerCase() ||
      typeof payload !== 'string' || !/^0x([0-9a-fA-F]{2}){1,512}$/.test(payload)) {
    throw new TypeError('Expected a short UTF-8 message and the connected account.');
  }
  const bytes = Uint8Array.from(payload.slice(2).match(/../g)!, hex => parseInt(hex, 16));
  const message = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!message.trim() || /[\p{Cf}\p{Cc}]/u.test(message.replaceAll('\n', ''))) throw new TypeError('Hidden characters are not supported.');
  return message;
}

export function transferRequest(params: unknown[], address: Address) {
  const tx = params[0] as Record<string, unknown>;
  if (params.length !== 1 || !tx || typeof tx !== 'object' ||
      Object.keys(tx).some(k => !['chainId','from','to','value','data'].includes(k)) ||
      (tx.chainId !== undefined && tx.chainId !== '0x61') ||
      (tx.data !== undefined && tx.data !== '0x') ||
      typeof tx.from !== 'string' || tx.from.toLowerCase() !== address.toLowerCase() ||
      typeof tx.to !== 'string' || !isAddress(tx.to) || tx.to === zeroAddress ||
      typeof tx.value !== 'string' || !/^0x[1-9a-fA-F][0-9a-fA-F]{0,63}$/.test(tx.value)) {
    throw new TypeError('Only simple tBNB transfers on BSC Testnet are supported.');
  }
  return { to: tx.to as Hex, amountTbnb: formatEther(BigInt(tx.value)) };
}
