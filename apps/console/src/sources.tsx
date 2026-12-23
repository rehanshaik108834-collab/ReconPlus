import { useSearchParams } from 'react-router-dom'
import { useSession } from './api'

const labels = {
  preloaded: 'Preloaded',
  mine: 'My payments',
  simulator: 'Simulator',
}
export function useSource() {
  const [params] = useSearchParams()
  const guest = !!useSession().demoRole
  const value = params.get('source') ?? ''
  return {
    guest,
    source: guest && Object.hasOwn(labels, value) ? value : undefined,
  }
}
export function SourceFilter({ form = false }: { form?: boolean }) {
  const { guest, source } = useSource()
  const [params, set] = useSearchParams()
  if (!guest) return null
  return (
    <select
      aria-label="Payment source"
      name="source"
      {...(form
        ? { defaultValue: source ?? '' }
        : {
            value: source ?? '',
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
              const next = new URLSearchParams(params)
              if (e.target.value) next.set('source', e.target.value)
              else next.delete('source')
              set(next)
            },
          })}
    >
      <option value="">All sources</option>
      {Object.entries(labels).map(([key, label]) => (
        <option key={key} value={key}>
          {label}
        </option>
      ))}
    </select>
  )
}
