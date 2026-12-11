import { useAuth } from './auth.tsx'
import { AuthForm } from './pages/AuthForm.tsx'
import { Admin } from './pages/Admin.tsx'
import { Dashboard } from './pages/Dashboard.tsx'
import { Home } from './pages/Home.tsx'
import { Link, navigate, usePath } from './router.tsx'

export function App() {
  const path = usePath()
  return (
    <>
      <Header />
      <main id="main">
        <Page path={path} />
      </main>
    </>
  )
}

function Page({ path }: { path: string }) {
  switch (path) {
    case '/':
      return <Home />
    case '/login':
      return <AuthForm key="login" mode="login" />
    case '/register':
      return <AuthForm key="register" mode="register" />
    case '/dashboard':
      return <Dashboard />
    case '/admin':
      return <Admin />
    default:
      return (
        <section className="card narrow">
          <h1>Page not found</h1>
          <Link href="/">Back home</Link>
        </section>
      )
  }
}

function Header() {
  const { user, logout } = useAuth()
  return (
    <header className="site-header">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <Link className="brand" href="/">
        FirstFrost
      </Link>
      <nav aria-label="Main">
        {user === undefined ? null : user ? (
          <>
            <Link href="/dashboard">Dashboard</Link>
            {/* Convenience only. The server returns 403 to non-admins regardless. */}
            {user.role === 'admin' && <Link href="/admin">Admin</Link>}
            <button
              type="button"
              className="ghost"
              onClick={() => {
                void logout().then(() => {
                  navigate('/')
                })
              }}
            >
              Log out
            </button>
          </>
        ) : (
          <>
            <Link href="/login">Log in</Link>
            <Link href="/register">Sign up</Link>
          </>
        )}
      </nav>
    </header>
  )
}
