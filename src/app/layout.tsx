import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Restaurant Intelligence | Operations Command Center',
  description: 'A hospitality operations workspace for restaurant teams.',
  applicationName: 'Restaurant Intelligence',
};

export const viewport: Viewport = {
  themeColor: '#090A0F',
  colorScheme: 'dark',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
