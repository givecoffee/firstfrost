import { useAuth } from '../auth.tsx'
import { Link } from '../router.tsx'

export function Home() {
  const { user } = useAuth()
  return (
    <section className="hero">
      <p className="eyebrow">Garden tracker · indoor and outdoor</p>
      <h1>Know what your plants need before the first frost does.</h1>
      <p className="lede">
        FirstFrost keeps track of every plant, bed and reservoir you grow, works offline in the
        yard, and warns you when the forecast turns against them.
      </p>
      <div className="actions">
        {user ? (
          <Link className="button" href="/dashboard">
            Go to your garden
          </Link>
        ) : (
          <>
            <Link className="button" href="/register">
              Create an account
            </Link>
            <Link className="button ghost" href="/login">
              Log in
            </Link>
          </>
        )}
      </div>
    </section>
  )
}
