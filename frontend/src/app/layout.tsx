import type { Metadata } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import { ApolloClientProvider } from '@/components/providers/ApolloProvider';
import { AuthProvider }         from '@/components/providers/AuthProvider';

// The bundled variable font covers the weights used by the UI and wordmark.
const sans = localFont({
  src: './fonts/plus-jakarta-sans.woff2',
  weight: '200 800',
  display: 'swap',
  variable: '--font-sans',
});

export const metadata: Metadata = {
  title:       'AskAITutor — AI-Powered Lecture Assistant',
  description: 'Learn smarter. Ask questions about any lecture via text or voice and get instant AI answers scoped to that lecture only.',
};

// Render the root layout.
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={sans.variable}>
      <head>
        <link
          rel="stylesheet"
          href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css"
        />
      </head>
      <body><ApolloClientProvider><AuthProvider>{children}</AuthProvider></ApolloClientProvider></body>
    </html>
  );
}
