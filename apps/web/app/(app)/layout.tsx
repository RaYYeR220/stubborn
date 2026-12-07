import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'Stubborn — tickets for verified fans, not bots',
  description:
    'A box office for fans’ AI agents on Concordium: a verified human behind every buyer, payment over x402, tickets as revocable credentials, resale only at face value.',
  metadataBase: new URL('https://stubborn-rayyer.vercel.app'),
  openGraph: { title: 'Stubborn — tickets for verified fans, not bots', images: ['/og.png'] },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Familjen+Grotesk:wght@400;500;600&family=Figtree:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap"
        />
      </head>
      <body>
        <nav className="nav">
          <Link className="brand" href="/">Stubborn</Link>
          <Link className="link" href="/demo">Try it</Link>
          <Link className="link" href="/box-office">Box office</Link>
          <Link className="link" href="/fans">Fans</Link>
          <Link className="link" href="/gate">Gate</Link>
          <Link className="link" href="/check">Check an agent</Link>
          <span className="spacer" />
          <a className="link" href="https://github.com/RaYYeR220/stubborn">GitHub</a>
          <span className="net mono">Concordium testnet</span>
        </nav>
        {children}
      </body>
    </html>
  );
}
