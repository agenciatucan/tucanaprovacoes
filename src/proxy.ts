import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { createServerClient, type CookieOptions } from "@supabase/ssr";

const SUPABASE_HOSTNAME = process.env.NEXT_PUBLIC_SUPABASE_URL
  ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname
  : '*.supabase.co';

function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    // fonts.googleapis.com: folha de estilo da fonte Manrope carregada em app/layout.tsx
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    `img-src 'self' data: blob: https://${SUPABASE_HOSTNAME}`,
    `media-src 'self' blob: https://${SUPABASE_HOSTNAME}`,
    `connect-src 'self' https://${SUPABASE_HOSTNAME} wss://${SUPABASE_HOSTNAME}`,
    "font-src 'self' https://fonts.gstatic.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

// Rotas que não precisam de autenticação.
// "/" é caso especial: comparado por igualdade exata, não por prefixo —
// senão TODO caminho (que sempre começa com "/") viraria "rota pública".
// /api/google/sync faz sua própria autenticação (header Authorization com CRON_SECRET,
// chamado pelo GitHub Actions sem sessão de navegador) — precisa ficar de fora do
// redirecionamento de sessão, senão o proxy barra a chamada antes de ela chegar na rota
// e sempre devolve 307 para /login (fazendo o workflow de sync falhar sempre).
// /api/auth/session e /api/auth/resend são chamadas por /definir-senha antes de existir sessão
// (a resend aplica rate limit próprio); /api/og é a imagem de preview buscada por crawlers
// (WhatsApp etc.) sem cookies — redirecionar essas rotas para /login quebra os três fluxos.
const PUBLIC_EXACT_ROUTES = ["/", "/api/google/sync", "/api/auth/session", "/api/auth/resend", "/api/og"];
// /auth/* (callback/confirm) e /definir-senha são acessados via link de e-mail (convite/reset),
// quando o usuário ainda não tem sessão — precisam ser públicos para trocar o código por sessão.
// /recuperar-senha é usada justamente por quem não consegue entrar.
const PUBLIC_PREFIX_ROUTES = ["/login", "/acesso", "/auth", "/definir-senha", "/recuperar-senha"];
const ADMIN_ROUTES = ["/admin"];
const CLIENT_ROUTES = ["/cliente"];

// Prefixos permitidos para o parâmetro ?redirect= após login.
// Nunca redirecionar para URLs externas ou paths arbitrários.
const SAFE_REDIRECT_PREFIXES = ["/admin", "/cliente"];

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const nonce = process.env.NODE_ENV === 'production'
    ? Buffer.from(crypto.randomUUID()).toString('base64')
    : undefined;

  const csp = nonce ? buildCsp(nonce) : undefined;
  const requestHeaders = new Headers(request.headers);
  if (nonce && csp) {
    requestHeaders.set('x-nonce', nonce);
    // O Next extrai o nonce da CSP do REQUEST para aplicá-lo aos <script>. Sem isto, na
    // Vercel os scripts saem sem nonce, a CSP bloqueia todo o JS e a página não carrega.
    requestHeaders.set('Content-Security-Policy', csp);
  }

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  if (csp) response.headers.set('Content-Security-Policy', csp);

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options?: CookieOptions }[]) {
          cookiesToSet.forEach(({ name, value, options }) => {
            request.cookies.set(name, value);
            response.cookies.set(name, value, {
              ...options,
              httpOnly: true,
              secure: process.env.NODE_ENV === "production",
              sameSite: "lax",
            });
          });
        },
      },
    }
  );

  // getClaims() valida a assinatura do JWT localmente (chaves ES256 via JWKS em cache),
  // sem a ida ao servidor de Auth que o getUser() fazia em TODA requisição.
  // Continua renovando a sessão (cookies) quando o access token expira.
  const { data: claimsData, error } = await supabase.auth.getClaims();
  const user = claimsData?.claims?.sub ? { id: claimsData.claims.sub } : null;

  const isPublicRoute =
    PUBLIC_EXACT_ROUTES.includes(pathname) ||
    PUBLIC_PREFIX_ROUTES.some((route) => pathname.startsWith(route));
  const isAdminRoute = ADMIN_ROUTES.some((route) => pathname.startsWith(route));
  const isClientRoute = CLIENT_ROUTES.some((route) => pathname.startsWith(route));

  if (isPublicRoute) {
    if (user && (pathname === "/" || pathname === "/login")) {
      const role = await getUserRole(supabase, user.id);
      return NextResponse.redirect(new URL(getDefaultRoute(role), request.url));
    }
    return response;
  }

  if (!user || error) {
    const loginUrl = new URL("/login", request.url);
    if (SAFE_REDIRECT_PREFIXES.some((p) => pathname.startsWith(p))) {
      loginUrl.searchParams.set("redirect", pathname);
    }
    return NextResponse.redirect(loginUrl);
  }

  // Rotas autenticadas fora de /admin e /cliente (ex.: /api/*) não dependem do papel
  if (!isAdminRoute && !isClientRoute) return response;

  const role = await getUserRole(supabase, user.id);

  if (isAdminRoute && role !== "admin" && role !== "equipe") {
    return NextResponse.redirect(new URL("/cliente", request.url));
  }

  if (isClientRoute && (role === "admin" || role === "equipe")) {
    return NextResponse.redirect(new URL("/admin", request.url));
  }

  return response;
}

async function getUserRole(supabase: ReturnType<typeof createServerClient>, userId: string) {
  const { data } = await supabase
    .from("user_profiles")
    .select("role")
    .eq("auth_user_id", userId)
    .single();

  return data?.role ?? "cliente";
}

function getDefaultRoute(role: string) {
  switch (role) {
    case "admin": return "/admin";
    case "equipe": return "/admin";
    default: return "/cliente";
  }
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
