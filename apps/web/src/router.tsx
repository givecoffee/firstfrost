import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router'
import { HomePage } from './routes/home.tsx'

const rootRoute = createRootRoute({
  component: () => (
    <div className="min-h-dvh">
      <Outlet />
    </div>
  ),
  notFoundComponent: () => <p className="p-6">Page not found.</p>,
})

const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: HomePage })

export const router = createRouter({ routeTree: rootRoute.addChildren([homeRoute]) })

// Makes <Link to="..."> type-checked against the route tree.
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
