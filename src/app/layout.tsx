import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import './guest.css';
import './staff.css';

export const metadata: Metadata = {
  title: 'Vyora | Hospitality Operations',
  description: 'A connected hospitality experience for guests and restaurant teams.',
  applicationName: 'Vyora',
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
