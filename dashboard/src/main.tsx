import React from 'react'
import ReactDOM from 'react-dom/client'
import * as Sentry from '@sentry/react'
import App from './App'
import GlobalErrorBoundary from './components/GlobalErrorBoundary'
import './index.css'

const sentryDsn = import.meta.env.VITE_SENTRY_DSN

if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    release: __APP_RELEASE__,
    environment: __APP_ENVIRONMENT__,
    sendDefaultPii: false,
    beforeSend(event) {
      if (event.request) {
        delete event.request.cookies
        if (event.request.headers) {
          delete event.request.headers['authorization']
          delete event.request.headers['Authorization']
          delete event.request.headers['cookie']
          delete event.request.headers['Cookie']
        }
      }
      if (event.user) {
        delete event.user.email
        delete event.user.ip_address
        delete event.user.username
      }
      return event
    },
  })
}

const AppTree = (
  <GlobalErrorBoundary>
    <App />
  </GlobalErrorBoundary>
)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {sentryDsn ? (
      <Sentry.ErrorBoundary fallback={<GlobalErrorBoundary />}>
        {AppTree}
      </Sentry.ErrorBoundary>
    ) : (
      AppTree
    )}
  </React.StrictMode>,
)