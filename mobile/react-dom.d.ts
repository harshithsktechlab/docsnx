// This project only installs @types/react. Type the mobile mount point.
declare module 'react-dom/client' {
  import type { ReactNode } from 'react'
  export function createRoot(container: Element): {
    render(children: ReactNode): void
    unmount(): void
  }
}
