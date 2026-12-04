'use client'

import type { ResumeRecord } from '@ansly/types'
import {
  Download,
  ExternalLink,
  Files,
  MapPin,
  MapPinPlus,
  Pencil,
  Plus,
  RefreshCcw,
  Star,
  Trash2,
  Upload,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { Dialog, useConfirm } from '@/components/dialog'
import { Badge, Button, Card, EmptyState, ErrorText, Field, IconButton, Input, Skeleton, Textarea } from '@/components/ui'
import {
  createResume,
  deleteResume,
  listRoleResumes,
  replaceRoleResume,
  resumeFileLink,
  setRoleDefaultResume,
  updateResume,
} from '@/lib/api'
import { errorMessage } from '@/lib/format'
import {
  PARSE_STATUS,
  ROLE_RESUME_ACCEPT,
  formatBytes,
  formatDate,
  roleResumeFileProblem,
  uploadRoleResumeFile,
} from '@/lib/resume'
import { createClient } from '@/lib/supabase/client'

async function userId() {
  const {
    data: { user },
  } = await createClient().auth.getUser()
  if (!user) throw new Error('Your session has expired. Sign in again.')
  return user.id
}

/** Opens a resume's original file: PDFs in a new tab, Word files as a download. */
export async function openResumeFile(resume: { id: string; fileType?: string; file_type?: string }) {
  const pdf = (resume.fileType ?? resume.file_type) === 'pdf'
  // Open the tab first (in the click), then point it at the signed link, so popup blockers allow it.
  const tab = pdf ? window.open('about:blank', '_blank') : null
  try {
    const { url } = await resumeFileLink(resume.id, pdf)
    if (tab) tab.location.href = url
    else window.location.assign(url)
  } catch (e) {
    tab?.close()
    toast.error(errorMessage(e))
  }
}

export function useRoleResumes() {
  const [items, setItems] = useState<ResumeRecord[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const refresh = useCallback(async () => {
    try {
      setItems((await listRoleResumes()).items)
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])
  useEffect(() => void refresh(), [refresh])
  return { items, error, refresh }
}

/** Short label for a library resume: its role, plus the location version when it has one. */
export function roleResumeLabel(resume: Pick<ResumeRecord, 'roleLabel' | 'location'>): string {
  return resume.location ? `${resume.roleLabel} · ${resume.location}` : resume.roleLabel ?? ''
}

export interface RoleGroup {
  key: string
  label: string
  note: string | null
  /** The version attached when no version matches the job's location. */
  defaultResume: ResumeRecord
  /** Default first, then the general version, then locations A–Z. */
  versions: ResumeRecord[]
}

const roleKey = (label: string | null | undefined) => (label ?? '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** Library rows grouped into roles (rows with the same label are versions of one role), as the API does. */
export function groupRoleResumes(items: ResumeRecord[]): RoleGroup[] {
  const groups = new Map<string, ResumeRecord[]>()
  for (const item of items) {
    const key = roleKey(item.roleLabel)
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  return [...groups.entries()].map(([key, rows]) => {
    const newest = [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const defaultResume = newest.find((r) => r.roleDefault) ?? newest.find((r) => !r.location) ?? newest[0]!
    const versions = [...rows].sort((a, b) => {
      if (a.id === defaultResume.id) return -1
      if (b.id === defaultResume.id) return 1
      if (!a.location) return -1
      if (!b.location) return 1
      return a.location.localeCompare(b.location)
    })
    return { key, label: defaultResume.roleLabel ?? '', note: defaultResume.roleNote ?? null, defaultResume, versions }
  })
}

type DialogMode =
  | { kind: 'new' }
  | { kind: 'version'; group: RoleGroup }
  | { kind: 'role'; resume: ResumeRecord }
  | { kind: 'location'; resume: ResumeRecord; group: RoleGroup }

/**
 * Upload a new role resume or a location version of a role, edit a role (label, note, employer-facing file name),
 * or change one version's location. `editing` (edit role) and `addingTo` (new version) are shortcuts for callers
 * outside the library. `onDone` gets the saved record.
 */
export function RoleResumeDialog({
  open,
  onClose,
  editing,
  addingTo,
  editingLocation,
  defaultLabel = '',
  onDone,
}: {
  open: boolean
  onClose: () => void
  editing?: ResumeRecord | null
  addingTo?: RoleGroup | null
  editingLocation?: { resume: ResumeRecord; group: RoleGroup } | null
  defaultLabel?: string
  onDone: (resume: ResumeRecord) => void
}) {
  const mode = useMemo<DialogMode>(
    () =>
      editingLocation
        ? { kind: 'location', resume: editingLocation.resume, group: editingLocation.group }
        : editing
          ? { kind: 'role', resume: editing }
          : addingTo
            ? { kind: 'version', group: addingTo }
            : { kind: 'new' },
    [editingLocation, editing, addingTo],
  )
  const [label, setLabel] = useState('')
  const [note, setNote] = useState('')
  const [location, setLocation] = useState('')
  const [attachmentName, setAttachmentName] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setLabel(editing?.roleLabel ?? defaultLabel)
    setNote(editing?.roleNote ?? '')
    setLocation(editingLocation?.resume.location ?? '')
    setAttachmentName(editing?.attachmentName ?? '')
    setFile(null)
    setError(null)
  }, [open, editing, editingLocation, defaultLabel])

  const takenLocations = useMemo(() => {
    const group = mode.kind === 'version' || mode.kind === 'location' ? mode.group : null
    const except = mode.kind === 'location' ? mode.resume.id : null
    return new Set((group?.versions ?? []).filter((r) => r.id !== except).map((r) => (r.location ?? '').toLowerCase()))
  }, [mode])

  async function save() {
    setError(null)
    if ((mode.kind === 'new' || mode.kind === 'role') && !label.trim()) return setError('Add the kind of role this resume is for.')
    if (mode.kind === 'version' && !location.trim()) return setError('Add the city this version is for.')
    if ((mode.kind === 'version' || mode.kind === 'location') && takenLocations.has(location.trim().toLowerCase())) {
      return setError(
        location.trim()
          ? `This role already has a ${location.trim()} version. Replace that file instead.`
          : 'This role already has a version without a location.',
      )
    }
    setBusy(true)
    try {
      if (mode.kind === 'role') {
        onDone(
          await updateResume(mode.resume.id, {
            roleLabel: label.trim(),
            roleNote: note.trim(),
            attachmentName: attachmentName.trim(),
          }),
        )
      } else if (mode.kind === 'location') {
        onDone(await updateResume(mode.resume.id, { location: location.trim() }))
      } else {
        if (!file) throw new Error('Choose a PDF or Word file.')
        const problem = roleResumeFileProblem(file)
        if (problem) throw new Error(problem)
        const uploaded = await uploadRoleResumeFile(createClient(), await userId(), file)
        onDone(
          await createResume({
            name: file.name,
            filePath: uploaded.path,
            fileType: uploaded.fileType,
            fileSize: uploaded.size,
            roleLabel: mode.kind === 'version' ? mode.group.label : label.trim(),
            roleNote: mode.kind === 'version' ? mode.group.note : note.trim() || null,
            location: location.trim() || null,
            attachmentName: mode.kind === 'new' ? attachmentName.trim() || null : null,
          }),
        )
      }
      onClose()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const title = {
    new: 'Add a role resume',
    version: `Add a location version · ${mode.kind === 'version' ? mode.group.label : ''}`,
    role: 'Edit role',
    location: 'Change location',
  }[mode.kind]
  const intro = {
    new: 'Ansly attaches it for this kind of role. Add city versions later, under the same role.',
    version: 'Ansly attaches this version for jobs in this city, and the role’s default everywhere else.',
    role: 'Changes apply to every location version of this role.',
    location: 'Jobs in this city get this version. Leave it empty to make this the role’s general version.',
  }[mode.kind]

  return (
    <Dialog open={open} onClose={() => !busy && onClose()} labelledBy="role-resume-title">
      <h2 id="role-resume-title" className="text-title">
        {title}
      </h2>
      <p className="mt-1 text-body-sm text-muted">{intro}</p>
      <form
        className="mt-5 space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        {(mode.kind === 'new' || mode.kind === 'role') && (
          <>
            <Field label="Role" htmlFor="role-label" required help="Any label, e.g. Backend Engineer, MERN Stack Developer.">
              <Input id="role-label" value={label} maxLength={120} autoFocus onChange={(e) => setLabel(e.target.value)} />
            </Field>
            <Field label="Use it for (optional)" htmlFor="role-note">
              <Textarea
                id="role-note"
                rows={2}
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="e.g. Node.js / Python backend and API roles"
              />
            </Field>
          </>
        )}
        {mode.kind !== 'role' && (
          <Field
            label={mode.kind === 'version' ? 'City' : 'City (optional)'}
            htmlFor="role-location"
            required={mode.kind === 'version'}
            help="Only used to pick the file. Employers never see it in the file name. Use “Remote” for remote jobs."
          >
            <Input
              id="role-location"
              icon={MapPin}
              value={location}
              maxLength={80}
              autoFocus={mode.kind !== 'new'}
              placeholder="e.g. Lahore"
              list="role-location-cities"
              onChange={(e) => setLocation(e.target.value)}
            />
            <datalist id="role-location-cities">
              {['Islamabad', 'Lahore', 'Karachi', 'Rawalpindi', 'Faisalabad', 'Multan', 'Peshawar', 'Remote'].map((city) => (
                <option key={city} value={city} />
              ))}
            </datalist>
          </Field>
        )}
        {(mode.kind === 'new' || mode.kind === 'role') && (
          <Field
            label="File name employers see (optional)"
            htmlFor="role-attachment-name"
            help="For every version of this role. Leave empty to use your name and the role, e.g. Muhammad_Abrar_Ahmed_Backend_Engineer.pdf. No city names."
          >
            <Input
              id="role-attachment-name"
              value={attachmentName}
              maxLength={150}
              placeholder="e.g. Muhammad_Abrar_Ahmed_Resume"
              onChange={(e) => setAttachmentName(e.target.value)}
            />
          </Field>
        )}
        {(mode.kind === 'new' || mode.kind === 'version') && (
          <Field label="File" htmlFor="role-file" required help="PDF or Word (.docx), up to 10 MB.">
            <input
              ref={input}
              id="role-file"
              type="file"
              accept={ROLE_RESUME_ACCEPT}
              className="sr-only"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            <Button
              type="button"
              variant="secondary"
              className="w-full min-w-0 !justify-start"
              title={file?.name}
              onClick={() => input.current?.click()}
            >
              <Upload className="h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{file ? file.name : 'Choose file'}</span>
            </Button>
          </Field>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            {mode.kind === 'role' || mode.kind === 'location' ? 'Save' : busy ? 'Uploading…' : 'Add resume'}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

/** The role resume library. `startUpload` opens the add dialog right away (e.g. from the command palette). */
export function RoleResumes({ startUpload = false }: { startUpload?: boolean }) {
  const { items, error, refresh } = useRoleResumes()
  const groups = useMemo(() => (items ? groupRoleResumes(items) : null), [items])
  const [dialog, setDialog] = useState<{ open: boolean; mode: DialogMode }>({ open: startUpload, mode: { kind: 'new' } })
  const [replacing, setReplacing] = useState<ResumeRecord | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const replaceInput = useRef<HTMLInputElement>(null)
  const [confirm, confirmDialog] = useConfirm()

  async function replace(resume: ResumeRecord, file: File | undefined) {
    if (!file) return
    const problem = roleResumeFileProblem(file)
    if (problem) return toast.error(problem)
    setBusy(resume.id)
    try {
      const uploaded = await uploadRoleResumeFile(createClient(), await userId(), file)
      const result = await replaceRoleResume(resume.id, {
        name: file.name,
        filePath: uploaded.path,
        fileType: uploaded.fileType,
        fileSize: uploaded.size,
      })
      toast.success(
        result.draftsUpdated
          ? `Replaced. ${result.draftsUpdated} unsent email${result.draftsUpdated === 1 ? '' : 's'} now attach the new file.`
          : 'Replaced',
      )
      await refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(null)
      setReplacing(null)
      if (replaceInput.current) replaceInput.current.value = ''
    }
  }

  async function makeDefault(resume: ResumeRecord) {
    setBusy(resume.id)
    try {
      await setRoleDefaultResume(resume.id)
      toast.success(`${resume.location ?? 'General'} version is now the default`)
      await refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  async function remove(resume: ResumeRecord, group: RoleGroup) {
    const last = group.versions.length === 1
    const ok = await confirm({
      title: last ? `Delete “${resume.roleLabel}”?` : `Delete the ${resume.location ?? 'general'} version?`,
      description:
        (last
          ? 'The file is deleted.'
          : resume.id === group.defaultResume.id
            ? 'The file is deleted and another version becomes the default.'
            : 'The file is deleted. Jobs in this city get the role’s default.') +
        ' Unsent emails that attach it will ask you to choose another resume.',
      confirmLabel: 'Delete',
    })
    if (!ok) return
    setBusy(resume.id)
    try {
      await deleteResume(resume.id)
      toast.success('Deleted')
      await refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const openNew = () => setDialog({ open: true, mode: { kind: 'new' } })

  return (
    <Card>
      {confirmDialog}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-body-sm text-muted">
          {groups === null
            ? 'Loading…'
            : `${groups.length} role${groups.length === 1 ? '' : 's'} · ${items!.length} file${items!.length === 1 ? '' : 's'} · PDF or Word, up to 10 MB`}
        </p>
        <Button size="sm" icon={Plus} onClick={openNew}>
          Add role resume
        </Button>
      </div>
      <input
        ref={replaceInput}
        type="file"
        accept={ROLE_RESUME_ACCEPT}
        className="sr-only"
        aria-label="Replacement resume file"
        onChange={(e) => replacing && void replace(replacing, e.target.files?.[0])}
      />
      <ErrorText>{error}</ErrorText>
      <div className="mt-4">
        {groups === null && !error && (
          <div className="space-y-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        )}
        {groups?.length === 0 && (
          <EmptyState
            icon={Files}
            title="No role resumes yet"
            description="Add, for example, a Backend Engineer resume and a Frontend Developer resume. PDF or Word. Add city versions (Lahore, Karachi…) under each role."
            action={
              <Button icon={Plus} onClick={openNew}>
                Add role resume
              </Button>
            }
          />
        )}
        {groups && groups.length > 0 && (
          <div className="animate-fade-in space-y-4">
            {groups.map((group) => {
              const cities = group.versions.filter((v) => v.location && v.id !== group.defaultResume.id).map((v) => v.location)
              return (
                <section key={group.key} className="rounded-xl border border-border" aria-label={group.label}>
                  <header className="flex flex-wrap items-start gap-3 border-b border-border px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <h3 className="font-medium">{group.label}</h3>
                      {group.note && <p className="mt-0.5 text-body-sm text-muted">{group.note}</p>}
                      <p className="mt-0.5 text-caption text-subtle">
                        Employers see: <span className="font-medium text-muted">{group.defaultResume.fileName}</span>
                      </p>
                      <p className="mt-0.5 text-caption text-subtle">
                        {cities.length > 0
                          ? `Jobs in ${cities.join(', ')} get that city’s version. Everywhere else, remote or unknown: ${group.defaultResume.location ?? 'the general'} version (default).`
                          : 'Every job gets the default. Add a city version for jobs in that city.'}
                      </p>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button size="sm" variant="secondary" icon={MapPinPlus} onClick={() => setDialog({ open: true, mode: { kind: 'version', group } })}>
                        Add city version
                      </Button>
                      <IconButton
                        icon={Pencil}
                        label="Edit role"
                        onClick={() => setDialog({ open: true, mode: { kind: 'role', resume: group.defaultResume } })}
                      />
                    </div>
                  </header>
                  <ul className="divide-y divide-border">
                    {group.versions.map((resume) => {
                      const status = PARSE_STATUS[resume.parseStatus]
                      const isDefault = resume.id === group.defaultResume.id
                      return (
                        <li key={resume.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 transition-colors hover:bg-surface-muted/50">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="inline-flex items-center gap-1 text-body-sm font-medium">
                                <MapPin className="h-3.5 w-3.5 text-muted" aria-hidden />
                                {resume.location ?? 'General'}
                              </span>
                              {isDefault && <Badge tone="accent">Default</Badge>}
                              <Badge>{resume.fileType.toUpperCase()}</Badge>
                              {resume.parseStatus !== 'parsed' && (
                                <Badge tone={status.tone} dot>
                                  {resume.parseStatus === 'failed' ? 'Text not read' : status.label}
                                </Badge>
                              )}
                            </div>
                            <p className="truncate text-caption text-subtle" title="Your uploaded file. Employers see the name above.">
                              {[resume.name, formatBytes(resume.fileSize), `updated ${formatDate(resume.updatedAt)}`].filter(Boolean).join(' · ')}
                            </p>
                            {resume.parseStatus === 'failed' && (
                              <p className="mt-0.5 text-caption text-muted">It can still be attached, but Ansly matches it by its label only.</p>
                            )}
                          </div>
                          <div className="flex items-center gap-1">
                            {!isDefault && (
                              <IconButton icon={Star} label="Make default" disabled={busy === resume.id} onClick={() => void makeDefault(resume)} />
                            )}
                            <IconButton
                              icon={resume.fileType === 'pdf' ? ExternalLink : Download}
                              label={resume.fileType === 'pdf' ? 'Open' : 'Download'}
                              onClick={() => void openResumeFile(resume)}
                            />
                            <IconButton
                              icon={Pencil}
                              label="Change location"
                              onClick={() => setDialog({ open: true, mode: { kind: 'location', resume, group } })}
                            />
                            <IconButton
                              icon={RefreshCcw}
                              label="Replace file"
                              disabled={busy === resume.id}
                              onClick={() => {
                                setReplacing(resume)
                                replaceInput.current?.click()
                              }}
                            />
                            <IconButton
                              icon={Trash2}
                              label="Delete"
                              tone="danger"
                              disabled={busy === resume.id}
                              onClick={() => void remove(resume, group)}
                            />
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })}
          </div>
        )}
      </div>
      <RoleResumeDialog
        open={dialog.open}
        editing={dialog.mode.kind === 'role' ? dialog.mode.resume : null}
        addingTo={dialog.mode.kind === 'version' ? dialog.mode.group : null}
        editingLocation={dialog.mode.kind === 'location' ? dialog.mode : null}
        onClose={() => setDialog((current) => ({ ...current, open: false }))}
        onDone={() => void refresh()}
      />
    </Card>
  )
}
