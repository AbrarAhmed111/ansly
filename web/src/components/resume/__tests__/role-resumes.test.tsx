/**
 * @jest-environment jsdom
 */
import type { ResumeRecord } from '@ansly/types'
import { render, screen, waitFor, within } from '@testing-library/react'
import { RoleResumes, groupRoleResumes, roleResumeLabel } from '../role-resumes'
import { listRoleResumes } from '@/lib/api'

jest.mock('@/lib/api', () => ({
  listRoleResumes: jest.fn(),
  createResume: jest.fn(),
  deleteResume: jest.fn(),
  replaceRoleResume: jest.fn(),
  resumeFileLink: jest.fn(),
  setRoleDefaultResume: jest.fn(),
  updateResume: jest.fn(),
}))
jest.mock('@/lib/supabase/client', () => ({ createClient: jest.fn() }))

function resume(id: string, label: string, location: string | null, extra: Partial<ResumeRecord> = {}): ResumeRecord {
  return {
    id, name: `${label} - ${location ?? 'General'}.pdf`, fileType: 'pdf', parseStatus: 'parsed', parseError: null,
    parsedContent: null, version: 1, isMaster: false, dismissedDiscrepancies: [], roleLabel: label, roleNote: null,
    location, roleDefault: false, attachmentName: 'Muhammad_Abrar_Ahmed_Resume', fileName: 'Muhammad_Abrar_Ahmed_Resume.pdf',
    fileSize: 1000, archivedAt: null, createdAt: '2026-11-01', updatedAt: '2026-11-01', ...extra,
  }
}

const ITEMS = [
  resume('lhr', 'Senior Full Stack Engineer', 'Lahore'),
  resume('isb', 'Senior Full Stack Engineer', 'Islamabad', { roleDefault: true }),
  resume('khi', 'senior full stack engineer', 'Karachi'),
  resume('be', 'Backend Engineer', null),
]

describe('role resume library', () => {
  it('groups versions under one role, default first', () => {
    const groups = groupRoleResumes(ITEMS)
    expect(groups.map((g) => g.label)).toEqual(['Senior Full Stack Engineer', 'Backend Engineer'])
    expect(groups[0]!.versions.map((v) => v.id)).toEqual(['isb', 'khi', 'lhr'])
    expect(groups[0]!.defaultResume.id).toBe('isb')
    // Existing rows from before location versions: no flag, no location, still their role's default.
    expect(groups[1]!.defaultResume.id).toBe('be')
    expect(roleResumeLabel(ITEMS[0]!)).toBe('Senior Full Stack Engineer · Lahore')
    expect(roleResumeLabel(ITEMS[3]!)).toBe('Backend Engineer')
  })

  it('shows each role with its default, city versions, and the name employers see', async () => {
    ;(listRoleResumes as jest.Mock).mockResolvedValue({ items: ITEMS })
    render(<RoleResumes />)
    const role = await waitFor(() => screen.getByRole('region', { name: 'Senior Full Stack Engineer' }))
    expect(within(role).getByText('Default')).toBeTruthy()
    expect(within(role).getByText(/Jobs in Karachi, Lahore get that city’s version/)).toBeTruthy()
    expect(within(role).getByText('Muhammad_Abrar_Ahmed_Resume.pdf')).toBeTruthy()
    expect(within(role).getAllByRole('button', { name: 'Make default' })).toHaveLength(2)
  })
})
