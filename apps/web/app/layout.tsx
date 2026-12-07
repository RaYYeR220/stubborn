import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'Stubborn — tickets for verified fans, not bots',
  description:
    'A box office for fans’ AI agents on Concordium: a verified human behind every buyer, payment over x402, tickets as revocable credentials, resale only at face value.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <nav className="nav">
          <Link className="brand" href="/">Stubborn</Link>
          <Link className="link" href="/demo">Try it</Link>
          <Link className="link" href="/box-office">Box office</Link>
          <Link className="link" href="/fans">Fans</Link>
          <Link className="link" href="/gate">Gate</Link>
          <Link className="link" href="/check">Check an agent</Link>
          <span className="spacer" />
          <span className="net mono">Concordium testnet</span>
        </nav>
        {children}
      </body>
    </html>
  );
}
