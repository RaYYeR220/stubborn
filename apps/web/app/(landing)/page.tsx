import Script from 'next/script';
import { MARKUP } from './markup';

export default function Landing() {
  return (
    <>
      <div style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: MARKUP }} />
      <Script src="/landing/house.js" strategy="afterInteractive" />
    </>
  );
}
