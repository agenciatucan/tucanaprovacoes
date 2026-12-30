// Página dinâmica para o proxy injetar o nonce da CSP nos <script>.
// Estática, ela sairia sem nonce e a CSP ('strict-dynamic') bloquearia todo o JavaScript.
export const dynamic = 'force-dynamic';

export default function RecuperarSenhaLayout({ children }: { children: React.ReactNode }) {
  return children;
}
