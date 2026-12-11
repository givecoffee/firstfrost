import { useAuth } from './auth.tsx'
import { AuthForm } from './pages/AuthForm.tsx'
import { Admin } from './pages/Admin.tsx'
import { Dashboard } from './pages/Dashboard.tsx'
import { GardenPage } from './pages/Garden.tsx'
import { Gardens } from './pages/Gardens.tsx'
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

const GARDEN_PATH = /^\/gardens\/([0-9a-f-]{36})$/

function Page({ path }: { path: string }) {
  const garden = GARDEN_PATH.exec(path)
  if (garden?.[1]) return <GardenPage key={garden[1]} id={garden[1]} />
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
    case '/gardens':
      return <Gardens />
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
            <Link href="/gardens">Gardens</Link>
            <Link href="/dashboard">Account</Link>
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
