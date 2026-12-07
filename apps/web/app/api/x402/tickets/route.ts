/** The x402 endpoint named in the box office's Agent Card: how an agent buys. */
const API = (process.env.NEXT_PUBLIC_API_URL ?? 'https://34-88-95-218.sslip.io').replace(/\/+$/, '');

export function GET() {
  return Response.json({
    scheme: 'exact',
    network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
    asset: 'CCD',
    steps: [
      { step: 'quote', method: 'POST', url: `${API}/api/quotes`, body: '{ eventId, section, quantity, ticketKeys[] }', auth: 'x-agent-id / x-agent-key / x-agent-time / x-agent-signature, signed with the agent’s CIS-8 key' },
      { step: 'checkout', method: 'POST', url: `${API}/api/quotes/{id}/checkout`, x402: 'answers 402 with requirements; pay with @x402/concordium (exact), fee sponsored' },
    ],
    extension: {
      name: 'concordium-credential-proof',
      what: 'a fresh Verified Fan presentation bound to this payment (network, payTo, asset, amount, nonce, expiry, resource)',
      registry: { index: '13276', subindex: '0' },
    },
    events: `${API}/api/events`,
  });
}
