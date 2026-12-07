/** @vitest-environment happy-dom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { DeletedItemError, StaleWriteError } from '../../lib/errors.ts'
import { WeddingContext, type WeddingContextValue } from '../../state/wedding-context.ts'
import type { Task, WeddingBundle } from '../../types.ts'
import { statusChipRowFits } from './statusChips.ts'
import { TasksTab } from './TasksTab.tsx'

const ritual: Task = {
  id: 'task-1',
  title: 'Book the hall',
  description: '',
  category: 'Venue',
  priority: 'High',
  ceremony: 'Wedding',
  status: 'Pending',
  dueDate: '',
  templateTitle: null,
  sortOrder: 1,
  functionId: 'fn-1',
  position: 1,
  assignedTo: null,
  side: null,
  updatedAt: '2026-10-26T10:00:00.000Z',
  actualCost: null,
  budgetCategoryId: null,
  costUpdatedAt: '',
}

const bundle: WeddingBundle = {
  wedding: { id: 'w1', coupleNames: 'A & B', weddingDate: '2027-04-24', city: 'Mumbai', community: 'hindu' },
  membership: { id: 'm1', role: 'groom', side: 'groom', displayName: 'Groom' },
  displayName: 'Groom',
  members: [],
  functions: [{ id: 'fn-1', name: 'Wedding', position: 1, phase: 'wedding_day', updatedAt: '2026-10-26T09:00:00.000Z' }],
  tasks: [ritual],
  budget: [],
  guests: [],
  milestones: [],
}

function weddingValue(overrides: Partial<WeddingContextValue>): WeddingContextValue {
  const unused = async () => {}
  return {
    ready: true,
    mode: 'remote',
    bundle,
    canEdit: true,
    notice: null,
    error: null,
    clearNotice: () => {},
    clearError: () => {},
    reload: () => {},
    refreshWedding: async () => bundle,
    refreshGuests: async () => bundle.guests,
    guestPingDown: false,
    startPreview: () => {},
    leavePreview: () => {},
    createWedding: unused,
    updateSettings: unused,
    saveTask: unused,
    deleteTask: unused,
    toggleTask: unused,
    saveFunction: unused,
    deleteFunction: unused,
    moveFunction: unused,
    moveTask: unused,
    saveBudgetItem: unused,
    deleteBudgetItem: unused,
    addPayment: unused,
    saveGuest: unused,
    deleteGuest: unused,
    saveMilestone: unused,
    deleteMilestone: unused,
    toggleMilestone: unused,
    createInvite: async () => ({ id: 'i', code: '123456', role: 'friend', side: 'bride', expiresAt: null, acceptedAt: null }),
    listInvites: async () => [],
    acceptInvite: unused,
    leaveWedding: unused,
    removeMember: unused,
    ...overrides,
  }
}

async function renderTab(value: WeddingContextValue) {
  ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement('div')
  document.body.append(container)
  const root: Root = createRoot(container)
  await act(async () => {
    root.render(
      <MemoryRouter>
        <WeddingContext.Provider value={value}>
          <TasksTab />
        </WeddingContext.Provider>
      </MemoryRouter>,
    )
  })
  return {
    container,
    async unmount() {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

function clickButton(container: HTMLElement, label: string) {
  const scopes = [container, document.body]
  const button = scopes.flatMap((scope) => [...scope.querySelectorAll('button')]).find((item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label)
  if (!button) throw new Error(`missing ${label}`)
  button.click()
}

describe('ritual editor conflicts', () => {
  it('offers reload or overwrite when the ritual changed, and closes when it was deleted', async () => {
    const saves: Array<{ overwrite?: boolean }> = []
    let refresh = 0
    const stale = await renderTab(weddingValue({
      saveTask: async (_draft, _id, guard) => {
        saves.push({ overwrite: guard?.overwrite })
        if (!guard?.overwrite) throw new StaleWriteError()
      },
      refreshWedding: async () => {
        refresh += 1
        return bundle
      },
    }))
    expect(stale.container.textContent).toContain('WEDDING DAY')
    expect(stale.container.textContent).toContain('1 task')
    expect(stale.container.textContent).toContain('24/04/2027')
    expect(stale.container.textContent).toContain('0 / 1 · 0%')
    expect(stale.container.textContent).toContain('Community ·')
    expect(stale.container.textContent).toContain('Planning')
    expect(stale.container.querySelector('h1')?.textContent).toBe('Planning')
    const events = [...stale.container.querySelectorAll('a')].find((link) => link.textContent?.trim() === 'Events')
    expect(events?.getAttribute('href')).toBe('/planning?tab=events')
    const banner = stale.container.querySelector('img')
    expect(banner?.getAttribute('alt')).toBe('Wedding planning banner')
    expect(banner?.getAttribute('src')).toBe('/planning-strip.webp')
    expect(stale.container.textContent).not.toContain('🎯')
    const chipRow = stale.container.querySelector('.count-chips')
    const chipLabels = [...(chipRow?.querySelectorAll('button') ?? [])].map((button) => button.textContent?.trim())
    expect(chipLabels).toEqual(['All · 1', 'Pending · 1', 'Done · 0'])
    expect(statusChipRowFits(['All · 0', 'Pending · 0', 'Done · 0'], 304)).toBe(true)
    expect(statusChipRowFits(chipLabels.filter((label): label is string => Boolean(label)), 304)).toBe(true)
    expect((chipRow as HTMLElement).style.padding).toBe('12px 8px 16px')
    expect((chipRow as HTMLElement).style.gap).toBe('6px')
    await act(async () => {
      clickButton(stale.container, 'Actions for Book the hall')
    })
    await act(async () => {
      clickButton(stale.container, 'Edit task')
    })
    await act(async () => {
      clickButton(stale.container, 'Save Changes')
    })
    expect(stale.container.textContent).toContain('This was changed by someone else')
    expect(stale.container.textContent).toContain('Book the hall')
    await act(async () => {
      clickButton(stale.container, 'Overwrite')
    })
    expect(saves.map((save) => Boolean(save.overwrite))).toEqual([false, true])
    expect(stale.container.textContent).not.toContain('This was changed by someone else')
    await stale.unmount()

    const deleted = await renderTab(weddingValue({
      saveTask: async () => {
        throw new DeletedItemError()
      },
      refreshWedding: async () => {
        refresh += 1
        return { ...bundle, tasks: [] }
      },
    }))
    await act(async () => {
      clickButton(deleted.container, 'Actions for Book the hall')
    })
    await act(async () => {
      clickButton(deleted.container, 'Edit task')
    })
    await act(async () => {
      clickButton(deleted.container, 'Save Changes')
    })
    expect(deleted.container.textContent).toContain('This item was deleted by someone else')
    expect(deleted.container.textContent).not.toContain('Edit Task')
    expect(deleted.container.textContent).not.toContain('Cannot coerce')
    expect(refresh).toBeGreaterThan(0)
    await deleted.unmount()
  })

  it('lists only tasks assigned to the member and hides a friend category', async () => {
    const friendBundle = {
      ...bundle,
      membership: { ...bundle.membership, role: 'friend' as const, side: 'bride' as const, userId: 'friend-1' },
      tasks: [
        { ...ritual, assignedTo: 'friend-1', side: 'bride' as const, category: 'Venue' as const },
        { ...ritual, id: 'other', title: 'Someone else', assignedTo: 'bride-1', side: 'groom' as const, category: 'Decor' as const },
      ],
    }
    const view = await renderTab(weddingValue({ bundle: friendBundle }))
    expect(view.container.textContent).not.toContain('Venue')
    expect(view.container.textContent).not.toContain('Decor')
    expect(view.container.textContent).toContain("Bride's side")
    expect(view.container.textContent).toContain("Groom's side")
    await act(async () => {
      clickButton(view.container, 'My tasks · 1')
    })
    expect(view.container.textContent).toContain('Book the hall')
    expect(view.container.textContent).not.toContain('Someone else')
    await view.unmount()
  })

  it('counts My tasks when the membership row id is not the auth user id', async () => {
    const memberRowId = 'member-row-9f3a'
    const authUserId = 'auth-user-4c2e'
    const roles = [
      ['bride', 'bride'],
      ['groom', 'groom'],
      ['family', 'bride'],
      ['family', 'groom'],
      ['friend', 'bride'],
      ['friend', 'groom'],
      ['planner', null],
    ] as const
    for (const [role, side] of roles) {
      const shaped = {
        ...bundle,
        membership: { id: memberRowId, userId: 'undefined', role, side, displayName: 'Asha' },
        members: [{ id: memberRowId, userId: authUserId, role, side, displayName: 'Asha' }],
        tasks: [{ ...ritual, assignedTo: authUserId, side: 'bride' as const }],
      }
      const view = await renderTab(weddingValue({ bundle: shaped }))
      expect(view.container.textContent).toContain('My tasks · 1')
      expect(view.container.textContent).toContain('Assigned to Asha')
      await view.unmount()
    }
  })

  it('shows a parent every task and edits only their own side', async () => {
    const parent = {
      ...bundle,
      membership: { ...bundle.membership, role: 'family' as const, side: 'bride' as const, displayName: 'Parent' },
      tasks: [
        { ...ritual, id: 'own', title: 'Bride ritual', side: 'bride' as const },
        { ...ritual, id: 'other', title: 'Groom ritual', side: 'groom' as const },
        { ...ritual, id: 'shared', title: 'Shared ritual', side: null },
      ],
    }
    const view = await renderTab(weddingValue({ bundle: parent }))
    expect(view.container.textContent).toContain('Bride ritual')
    expect(view.container.textContent).toContain('Groom ritual')
    expect(view.container.textContent).toContain('Shared ritual')
    expect(view.container.querySelector('[aria-label="Actions for Bride ritual"]')).toBeTruthy()
    expect(view.container.querySelector('[aria-label="Actions for Groom ritual"]')).toBeNull()
    expect(view.container.querySelector('[aria-label="Actions for Shared ritual"]')).toBeNull()
    expect(view.container.textContent).toContain('Only the couple or planner can edit shared tasks.')
    await view.unmount()
  })

  it('shows an optional cost and budget category, and hides the rupee chip from a friend', async () => {
    const priced = {
      ...bundle,
      tasks: [{ ...ritual, actualCost: 2500, budgetCategoryId: null }],
      budget: [{
        id: 'hall',
        category: 'Venue',
        currency: 'INR' as const,
        estimated: 100000,
        actual: 0,
        paid: false,
        notes: '',
        paidBySide: 'both' as const,
        splits: [],
        partPayments: [],
      }],
    }
    const view = await renderTab(weddingValue({ bundle: priced }))
    expect(view.container.textContent).toContain('₹2,500')
    await act(async () => {
      clickButton(view.container, 'Actions for Book the hall')
    })
    await act(async () => {
      clickButton(view.container, 'Edit task')
    })
    expect(document.body.textContent).toContain('Actual cost (₹)')
    expect(document.body.textContent).toContain('Budget category')
    const cost = document.body.querySelector('input[placeholder="—"]')
    expect(cost).toBeInstanceOf(HTMLInputElement)
    expect((cost as HTMLInputElement).disabled).toBe(false)
    await view.unmount()

    const hidden = await renderTab(weddingValue({
      bundle: {
        ...priced,
        membership: { ...bundle.membership, role: 'friend', side: 'bride' },
      },
    }))
    expect(hidden.container.textContent).not.toContain('₹2,500')
    expect(hidden.container.textContent).not.toContain('Actual cost')
    await hidden.unmount()

    const planner = await renderTab(weddingValue({
      bundle: {
        ...priced,
        membership: { ...bundle.membership, role: 'planner', side: null },
      },
    }))
    await act(async () => {
      clickButton(planner.container, 'Actions for Book the hall')
    })
    await act(async () => {
      clickButton(planner.container, 'Edit task')
    })
    const plannerCost = document.body.querySelector('input[placeholder="—"]')
    const category = document.body.querySelector('select[aria-label="Budget category"]')
    expect(plannerCost).toBeInstanceOf(HTMLInputElement)
    expect((plannerCost as HTMLInputElement).disabled).toBe(true)
    expect(category).toBeInstanceOf(HTMLSelectElement)
    expect((category as HTMLSelectElement).disabled).toBe(true)
    await planner.unmount()
  })
})
