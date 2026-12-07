import Link from 'next/link';

export default function Home() {
  return (
    <main className="page" style={{ minHeight: '70vh', display: 'grid', alignContent: 'center' }}>
      <h1 className="h1" style={{ fontSize: 'clamp(48px, 8vw, 104px)' }}>Box offices guess who’s a bot.<br />Stubborn asks for proof.</h1>
      <p className="lede">Tickets that only verified fans’ agents can buy, only at face value. A fan verifies once with a zero-knowledge proof; their AI agent carries it, pays over x402, and holds every ticket as a revocable credential. Live on Concordium testnet.</p>
      <div style={{ display: 'flex', gap: 10 }}>
        <Link className="btn primary" href="/demo">Run it yourself</Link>
        <Link className="btn" href="/box-office">Watch the box office</Link>
      </div>
    </main>
  );
}
