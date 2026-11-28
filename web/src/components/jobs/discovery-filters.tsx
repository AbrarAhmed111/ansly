'use client'

import type { DiscoveryRegion, DiscoveryWorkMode } from '@ansly/types'
import { Ban, RotateCcw, Save } from 'lucide-react'
import { Button, Card, Checkbox, Chip, Field, Input, Select } from '@/components/ui'
import { TagInput } from '@/components/tag-input'
import {
  DEFAULT_SEARCH,
  POSTED_LABELS,
  REGIONS,
  REGION_LABELS,
  SCORE_THRESHOLDS,
  SORT_LABELS,
  VISA_LABELS,
  WORK_MODE_LABELS,
  activeFilterCount,
  type JobSearchState,
} from '@/lib/job-discovery'

const WORK_MODES: DiscoveryWorkMode[] = ['remote', 'hybrid', 'onsite']

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value]
}

function ChipGroup<T extends string>({
  label,
  options,
  labels,
  value,
  onChange,
}: {
  label: string
  options: readonly T[]
  labels: Record<T, string>
  value: T[]
  onChange: (next: T[]) => void
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 text-caption font-medium uppercase tracking-wide text-muted">{label}</legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => (
          <Chip key={option} selected={value.includes(option)} onClick={() => onChange(toggle(value, option))}>
            {labels[option]}
          </Chip>
        ))}
      </div>
    </fieldset>
  )
}

export function DiscoveryFilters({
  state,
  onChange,
  roles,
  onRolesChange,
  autoOutreach,
  onAutoOutreachChange,
  onSaveDefaults,
  saving,
}: {
  state: JobSearchState
  onChange: (next: JobSearchState) => void
  roles: string[]
  onRolesChange: (roles: string[]) => void
  autoOutreach: boolean
  onAutoOutreachChange: (value: boolean) => void
  onSaveDefaults: () => void
  saving: boolean
}) {
  const set = <K extends keyof JobSearchState>(key: K, value: JobSearchState[K]) => onChange({ ...state, [key]: value })
  const count = activeFilterCount(state)

  return (
    <Card className="space-y-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-h5">Filters</h2>
        <div className="flex items-center gap-1">
          {count > 0 && (
            <Button variant="ghost" size="sm" icon={RotateCcw} onClick={() => onChange({ ...DEFAULT_SEARCH, status: state.status })}>
              Clear ({count})
            </Button>
          )}
        </div>
      </div>

      <Field label="Target roles" htmlFor="discovery-roles" help="Titles you want. They raise the match score; they never hide a job.">
        <TagInput id="discovery-roles" value={roles} onChange={onRolesChange} placeholder="Frontend Engineer, Full-stack…" />
      </Field>

      <ChipGroup label="Work mode" options={WORK_MODES} labels={WORK_MODE_LABELS} value={state.workModes}
        onChange={(next) => set('workModes', next)} />

      <ChipGroup label="Open to (region)" options={REGIONS} labels={REGION_LABELS} value={state.regions}
        onChange={(next) => set('regions', next)} />
      <Checkbox id="discovery-unknown-region" label="Also show remote jobs that state no region"
        checked={state.includeUnknownRegion} onChange={(value) => set('includeUnknownRegion', value)} />

      <ChipGroup label="Exclude region" options={REGIONS} labels={REGION_LABELS} value={state.excludeRegions}
        onChange={(next) => set('excludeRegions', next)} />

      <Field label="Visa" htmlFor="discovery-visa">
        <Select id="discovery-visa" value={state.visa} onChange={(e) => set('visa', e.target.value as JobSearchState['visa'])}>
          {(Object.keys(VISA_LABELS) as JobSearchState['visa'][]).map((key) => (
            <option key={key} value={key}>{VISA_LABELS[key]}</option>
          ))}
        </Select>
      </Field>

      <Field label="Include keywords" htmlFor="discovery-include" help="Keep jobs that mention these words.">
        <TagInput id="discovery-include" value={state.include} onChange={(next) => set('include', next)} placeholder="python, fintech…" />
      </Field>
      {state.include.length > 1 && (
        <Field label="Keyword match" htmlFor="discovery-include-mode">
          <Select id="discovery-include-mode" value={state.includeMode}
            onChange={(e) => set('includeMode', e.target.value as 'any' | 'all')}>
            <option value="any">Any of them</option>
            <option value="all">All of them</option>
          </Select>
        </Field>
      )}

      <Field label="Exclude keywords" htmlFor="discovery-exclude" help="Hide jobs that mention any of these.">
        <TagInput id="discovery-exclude" value={state.exclude} onChange={(next) => set('exclude', next)} placeholder="clearance, php…" />
      </Field>

      <Field label="Company" htmlFor="discovery-company">
        <Input id="discovery-company" value={state.company} placeholder="Any company"
          onChange={(e) => set('company', e.target.value)} />
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Posted" htmlFor="discovery-posted">
          <Select id="discovery-posted" value={String(state.postedWithinDays)}
            onChange={(e) => set('postedWithinDays', Number(e.target.value))}>
            {Object.entries(POSTED_LABELS).map(([days, label]) => (
              <option key={days} value={days}>{label}</option>
            ))}
          </Select>
        </Field>
        <Field label="Match" htmlFor="discovery-score">
          <Select id="discovery-score" value={String(state.minScore)} onChange={(e) => set('minScore', Number(e.target.value))}>
            {Object.entries(SCORE_THRESHOLDS).map(([score, label]) => (
              <option key={score} value={score}>{label}</option>
            ))}
          </Select>
        </Field>
      </div>

      <Field label="Sort" htmlFor="discovery-sort">
        <Select id="discovery-sort" value={state.sort} onChange={(e) => set('sort', e.target.value as JobSearchState['sort'])}>
          {Object.entries(SORT_LABELS).map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </Select>
      </Field>

      <div className="space-y-3 border-t border-border pt-4">
        <Checkbox id="discovery-auto-outreach" label="Email recruiters automatically when a listing publishes a recruitment address"
          checked={autoOutreach} onChange={onAutoOutreachChange} />
        <p className="flex items-start gap-2 text-caption text-muted">
          <Ban className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          Emails use Job Outreach. Each one is sent only when its recipient, instructions and resume checks are confident,
          and every send appears in Job Outreach history.
        </p>
        <Button variant="secondary" className="w-full" icon={Save} loading={saving} onClick={onSaveDefaults}>
          Save as my defaults
        </Button>
      </div>
    </Card>
  )
}
