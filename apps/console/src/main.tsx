import { Journey } from './journey'
import { Experiments } from './experiments'
import { Store } from './store'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { cache, useRights } from './api'
import {
  Exceptions,
  CaseDetail,
  Failures,
  FailureDetail,
  AuditLog,
} from './operations'
import { Simulator } from './simulator'
import { Reconciliation, Imports, RunDetail, PayoutDetail } from './recon'
import { Ledger } from './ledger'

import { Access, Restricted } from './shell'
import '@fontsource-variable/inter'
import './style.css'
import './dashboard.css'
import { OverviewPage } from './overview'
import { Payments, PaymentDetail } from './payments'
function Pages() {
  const rights = useRights()
  return (
    <Routes>
      <Route path="/exceptions" element={<Exceptions />} />
      <Route path="/exceptions/:id" element={<CaseDetail />} />
      <Route path="/failures" element={<Failures />} />
      <Route path="/failures/:id" element={<FailureDetail />} />
      <Route
        path="/audit"
        element={rights.admin ? <AuditLog /> : <Restricted />}
      />
      <Route
        path="/chaos"
        element={rights.admin ? <Simulator /> : <Restricted />}
      />
      <Route path="/reconciliation" element={<Reconciliation />} />
      <Route path="/reconciliation/runs/:id" element={<RunDetail />} />
      <Route path="/reconciliation/imports/:id" element={<Imports />} />
      <Route path="/reconciliation/payouts/:id" element={<PayoutDetail />} />
      <Route
        path="/ledger"
        element={rights.finance ? <Ledger /> : <Restricted />}
      />
      {rights.store && <Route path="/experiments" element={<Experiments />} />}
      {rights.store && <Route path="/journey" element={<Journey />} />}
      {rights.store && <Route path="/store" element={<Store />} />}
      <Route path="/overview" element={<OverviewPage />} />
      <Route path="/payments" element={<Payments />} />
      <Route path="/payments/:id" element={<PaymentDetail />} />
      <Route path="*" element={<Navigate to="/overview" replace />} />
    </Routes>
  )
}
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={cache}>
    <BrowserRouter>
      <Access>
        <Pages />
      </Access>
    </BrowserRouter>
  </QueryClientProvider>,
)
