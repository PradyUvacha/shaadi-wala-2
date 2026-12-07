/** @vitest-environment happy-dom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { DUPLICATE_CATEGORY_MESSAGE } from '../../lib/budgetCategories.ts'
import { WeddingContext, type WeddingContextValue } from '../../state/wedding-context.ts'
import type { BudgetItem, Task, WeddingBundle } from '../../types.ts'
import { BudgetTab } from './BudgetTab.tsx'

const venue: BudgetItem = {
  id: 'venue',
  category: 'Venue',
  currency: 'INR',
  estimated: 1000,
  actual: 0,
  paid: false,
  notes: '',
  paidBySide: 'both',
  splits: [],
  partPayments: [],
}

const bundle: WeddingBundle = {
  wedding: { id: 'w1', coupleNames: 'A & B', weddingDate: '2027-04-24', city: 'Mumbai', community: 'hindu' },
  membership: { id: 'm1', role: 'bride', side: 'bride', displayName: 'Asha' },
  displayName: 'Asha',
  members: [],
  functions: [],
  tasks: [],
  budget: [venue],
  guests: [],
  milestones: [],
}

function weddingValue(saves: string[]): WeddingContextValue {
  const unused = async () => {}
  return {
    ready: true,
    mode: 'preview',
    bundle,
    canEdit: true,
    notice: null,
    error: null,
    clearNotice: () => {},
    clearError: () => {},
    reload: () => {},
    refreshWedding: async () => bundle,
    refreshGuests: async () => [],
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
    saveBudgetItem: async (draft) => {
      saves.push(draft.category)
    },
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
  }
}

function setNativeValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
}

describe('duplicate category', () => {
  it('keeps the new-category sheet open and names the clash', async () => {
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const saves: string[] = []
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <WeddingContext.Provider value={weddingValue(saves)}>
            <BudgetTab />
          </WeddingContext.Provider>
        </MemoryRouter>,
      )
    })
    const add = container.querySelector('button[aria-label="Add"]')
    if (!(add instanceof HTMLButtonElement)) throw new Error('missing add')
    await act(async () => {
      add.click()
    })
    const inputs = [...document.body.querySelectorAll('input')]
    const name = inputs.find((input) => input.getAttribute('placeholder') === 'Venue')
    const amount = inputs.find((input) => input !== name && input.getAttribute('inputmode') === 'numeric')
    if (!(name instanceof HTMLInputElement) || !(amount instanceof HTMLInputElement)) throw new Error('missing fields')
    await act(async () => {
      setNativeValue(name, ' venue ')
      name.dispatchEvent(new InputEvent('input', { bubbles: true, data: ' venue ', inputType: 'insertText' }))
      setNativeValue(amount, '2500')
      amount.dispatchEvent(new InputEvent('input', { bubbles: true, data: '2500', inputType: 'insertText' }))
    })
    const save = [...document.body.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Add category')
    if (!save) throw new Error('missing save')
    await act(async () => {
      save.click()
    })
    expect(document.body.textContent).toContain(DUPLICATE_CATEGORY_MESSAGE)
    expect([...document.body.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Add category')).toBe(true)
    expect(saves).toEqual([])
    await act(async () => root.unmount())
    container.remove()
  })

  it('does not offer a custom split, and still shows a saved custom split', async () => {
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <WeddingContext.Provider value={weddingValue([])}>
            <BudgetTab />
          </WeddingContext.Provider>
        </MemoryRouter>,
      )
    })
    const add = container.querySelector('button[aria-label="Add"]')
    if (!(add instanceof HTMLButtonElement)) throw new Error('missing add')
    await act(async () => {
      add.click()
    })
    const options = [...document.body.querySelectorAll('option')].map((option) => option.textContent?.trim())
    expect(options).toEqual(["Bride's side", "Groom's side", 'Both sides'])
    expect(document.body.textContent).toContain("Bride's side 100%")
    expect(document.body.textContent).not.toContain('Custom')
    await act(async () => root.unmount())
    container.remove()

    const saved = bundle.budget
    bundle.budget = [{
      ...venue,
      paidBySide: 'custom',
      splits: [
        { id: 'uncle', name: 'Uncle', pct: 40, side: 'groom' },
        { id: 'bride', name: "Bride's side", pct: 60, side: 'bride' },
      ],
    }]
    const again = document.createElement('div')
    document.body.append(again)
    const second: Root = createRoot(again)
    try {
      await act(async () => {
        second.render(
          <MemoryRouter>
            <WeddingContext.Provider value={weddingValue([])}>
              <BudgetTab />
            </WeddingContext.Provider>
          </MemoryRouter>,
        )
      })
      const rename = [...again.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Rename')
      if (!(rename instanceof HTMLButtonElement)) throw new Error('missing rename')
      await act(async () => {
        rename.click()
      })
      expect(document.body.textContent).toContain("Uncle 40% · Groom's side")
      expect(document.body.textContent).toContain("Bride's side 60%")
      const custom = [...document.body.querySelectorAll('option')].find((option) => option.textContent?.trim() === 'Custom split')
      expect(custom).toBeTruthy()
      expect((custom as HTMLOptionElement).disabled).toBe(true)
    } finally {
      bundle.budget = saved
      await act(async () => second.unmount())
      again.remove()
    }
  })

  it('marks task-driven actual with Auto, edits the plan inline, and splits by side', async () => {
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const savedBudget = bundle.budget
    const savedTasks = bundle.tasks
    const done: Task = {
      id: 'done',
      title: 'Hall',
      description: '',
      category: 'Venue',
      priority: 'High',
      ceremony: 'Wedding',
      status: 'Completed',
      dueDate: '',
      templateTitle: null,
      sortOrder: 1,
      functionId: null,
      position: 1,
      assignedTo: null,
      side: null,
      updatedAt: '',
      actualCost: 251,
      budgetCategoryId: 'venue',
      costUpdatedAt: '',
    }
    bundle.budget = [{ ...venue, estimated: 100 }]
    bundle.tasks = [done]
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <WeddingContext.Provider value={weddingValue([])}>
              <BudgetTab />
            </WeddingContext.Provider>
          </MemoryRouter>,
        )
      })
      expect(container.textContent).toContain('Auto')
      expect(container.textContent).toContain('251%')
      expect(container.textContent).toContain("Bride's side: Budget ₹50 · Actual ₹126")
      expect(container.textContent).toContain("Groom's side: Budget ₹50 · Actual ₹125")
      expect(container.textContent).not.toContain('Custom split')
      const bar = [...container.querySelectorAll('div')].find((node) => node.style.width === '100%' && node.style.height === '100%')
      expect(bar?.style.background).toBe('#B42318')
      const edit = [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Edit')
      if (!(edit instanceof HTMLButtonElement)) throw new Error('missing edit')
      await act(async () => {
        edit.click()
      })
      const input = container.querySelector('input')
      expect(input).toBeInstanceOf(HTMLInputElement)
      expect((input as HTMLInputElement).value).toBe('100')
    } finally {
      bundle.budget = savedBudget
      bundle.tasks = savedTasks
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('does not mark Actual as auto-calc for a pending uncategorised cost', async () => {
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const savedBudget = bundle.budget
    const savedTasks = bundle.tasks
    const loose = (status: Task['status']): Task => ({
      id: 'tip',
      title: 'Tip',
      description: '',
      category: 'Other',
      priority: 'Low',
      ceremony: 'Wedding',
      status,
      dueDate: '',
      templateTitle: null,
      sortOrder: 1,
      functionId: null,
      position: 1,
      assignedTo: null,
      side: null,
      updatedAt: '',
      actualCost: 500,
      budgetCategoryId: null,
      costUpdatedAt: '',
    })
    bundle.budget = [{ ...venue, estimated: 1000 }]
    bundle.tasks = [loose('Pending')]
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <WeddingContext.Provider value={weddingValue([])}>
              <BudgetTab />
            </WeddingContext.Provider>
          </MemoryRouter>,
        )
      })
      expect(container.textContent).toContain('Uncategorised')
      expect(container.textContent).not.toContain('auto-calc')
      bundle.tasks = [loose('Completed')]
      await act(async () => {
        root.render(
          <MemoryRouter>
            <WeddingContext.Provider value={weddingValue([])}>
              <BudgetTab />
            </WeddingContext.Provider>
          </MemoryRouter>,
        )
      })
      expect(container.textContent).toContain('auto-calc')
    } finally {
      bundle.budget = savedBudget
      bundle.tasks = savedTasks
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('groups contributing tasks under the event, with the rupee on the task', async () => {
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const savedBudget = bundle.budget
    const savedTasks = bundle.tasks
    const row = (id: string, title: string, ceremony: string, amount: number, status: Task['status']): Task => ({
      id,
      title,
      description: '',
      category: 'Venue',
      priority: 'High',
      ceremony,
      status,
      dueDate: '',
      templateTitle: null,
      sortOrder: 1,
      functionId: null,
      position: 1,
      assignedTo: null,
      side: null,
      updatedAt: '',
      actualCost: amount,
      budgetCategoryId: 'venue',
      costUpdatedAt: '',
    })
    bundle.budget = [{ ...venue, estimated: 100000 }]
    bundle.tasks = [
      row('hall', 'Hall', 'Wedding', 40000, 'Completed'),
      row('stage', 'Stage', 'Mehendi', 15000, 'Completed'),
      row('lights', 'Lights', 'Wedding', 10000, 'Pending'),
    ]
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <WeddingContext.Provider value={weddingValue([])}>
              <BudgetTab />
            </WeddingContext.Provider>
          </MemoryRouter>,
        )
      })
      const expand = [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Tap to expand')
      if (!(expand instanceof HTMLButtonElement)) throw new Error('missing expand')
      await act(async () => {
        expand.click()
      })
      const text = container.textContent ?? ''
      expect(text).toContain('Mehendi')
      expect(text).toContain('Wedding')
      expect(text).toContain('Stage')
      expect(text).toContain('₹40,000')
      expect(text).toContain('Planned ₹10,000')
      expect(text.indexOf('Mehendi')).toBeLessThan(text.indexOf('Stage'))
      expect(text.indexOf('Wedding')).toBeLessThan(text.indexOf('Hall'))
      expect(text.indexOf('Hall')).toBeLessThan(text.indexOf('Lights'))
      expect(text).not.toContain('Wedding > Hall')
    } finally {
      bundle.budget = savedBudget
      bundle.tasks = savedTasks
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
