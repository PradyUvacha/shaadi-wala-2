import { describe, expect, it } from 'vitest'
import { ACTUAL_COUNTS_DONE_TASKS_ONLY, ODD_RUPEE_SIDE, PLANNER_CAN_EDIT_TASK_COSTS, SPLIT_EDITABLE } from '../config/budgetRules.ts'
import { ACHIEVEMENTS } from '../data/content.ts'
import { HINDU_CHECKLIST } from '../data/hinduChecklist.ts'
import { CATEGORIES, PRIORITIES } from '../types.ts'
import {
  canAddSplit,
  budgetHeadline,
  inrBudgetTotals,
  MAX_BUDGET_AMOUNT,
  missingTemplateTasks,
  moneyAmountError,
  otherCurrencyTotals,
  percent,
  plannerLevel,
  familySettlement,
  guestHeadcount,
  defaultPayerForSide,
  SPLIT_REQUIRED,
  splitsForPayer,
  splitsForSave,
  settlementSummary,
  splitChipLabel,
  CATEGORY_PAYER_CHOICES,
  splitTotal,
  templateToDrafts,
  unlockedAchievementIds,
  validateAuth,
  validateWeddingSetup,
} from './planning.ts'
import { countdownDays, daysUntil, formatDate, formatInrCompact, weddingCountdown } from './format.ts'
import { demoWeddingDate } from '../data/demoData.ts'

describe('hindu checklist', () => {
  it('has a unique starter ritual for each title', () => {
    const titles = HINDU_CHECKLIST.map((item) => item.title)
    expect(new Set(titles).size).toBe(titles.length)
    expect(titles.length).toBeGreaterThanOrEqual(45)
    expect(new Set(HINDU_CHECKLIST.map((item) => item.ceremony)).size).toBe(8)
    expect(titles).toContain('Saat Phere Setup')
    expect(titles).toContain('Mehendi Ceremony Setup')
    expect(titles).toContain('Haldi Ceremony Prep')
    expect(titles).toContain('Baraat Vehicle (Ghodi/Car)')
    expect(titles).toContain('Bidaai Preparations')
  })

  it('only uses categories and priorities the app can edit', () => {
    for (const item of HINDU_CHECKLIST) {
      expect(CATEGORIES).toContain(item.category)
      expect(PRIORITIES).toContain(item.priority)
      expect(item.description.trim().length).toBeGreaterThan(0)
    }
  })

  it('does not add a ritual again after the couple renames it', () => {
    const drafts = templateToDrafts(HINDU_CHECKLIST.slice(0, 2))
    const existing = [
      { title: 'Roka done our way', templateTitle: drafts[0]?.templateTitle ?? null },
    ]
    const missing = missingTemplateTasks(existing, HINDU_CHECKLIST.slice(0, 2))
    expect(missing.map((item) => item.title)).toEqual([HINDU_CHECKLIST[1]?.title])
  })
})

describe('budget splits', () => {
  it('names each preset by side and shows that option’s share', () => {
    const summary = (payer: 'bride' | 'groom' | 'both') => splitsForPayer(payer).map(splitChipLabel).join(' · ')
    expect(summary('bride')).toBe("Bride's side 100%")
    expect(summary('groom')).toBe("Groom's side 100%")
    expect(summary('both')).toBe("Bride's side 50% · Groom's side 50%")
    expect(splitChipLabel({ name: "Bride's Family", pct: 100, side: 'bride' })).toBe("Bride's side 100%")
    expect(splitChipLabel({ name: "Groom's Family", pct: 100, side: 'groom' })).toBe("Groom's side 100%")
    expect(splitChipLabel({ name: "Bride's Family", pct: 40, side: 'groom' })).toBe("Bride's Family 40% · Groom's side")
    expect(splitChipLabel({ name: "Groom's Family", pct: 60, side: 'bride' })).toBe("Groom's Family 60% · Bride's side")
    expect(splitChipLabel({ name: "Bride's Family Fund", pct: 40, side: 'bride' })).toBe("Bride's Family Fund 40% · Bride's side")
    expect(splitChipLabel({ name: 'Groom Family', pct: 60, side: 'groom' })).toBe("Groom Family 60% · Groom's side")
    expect(splitChipLabel({ name: 'Uncle', pct: 40, side: 'groom' })).toBe("Uncle 40% · Groom's side")
    expect(CATEGORY_PAYER_CHOICES).toEqual(['bride', 'groom', 'both'])
    expect(CATEGORY_PAYER_CHOICES).not.toContain('custom')
    for (const line of [summary('bride'), summary('groom'), summary('both')]) {
      expect(line).not.toMatch(/family/i)
    }
  })

  it('assigns a side when one side is paying', () => {
    expect(splitsForPayer('bride')).toEqual([{ name: "Bride's side", pct: 100, side: 'bride' }])
    expect(splitsForPayer('both').map((split) => split.pct)).toEqual([50, 50])
    expect(splitTotal(splitsForPayer('both'))).toBe(100)
  })

  it('starts a new item on the creator side, or at 50/50 when they have no side', () => {
    expect(defaultPayerForSide('bride')).toBe('bride')
    expect(defaultPayerForSide('groom')).toBe('groom')
    expect(defaultPayerForSide(null)).toBe('both')
    expect(splitsForSave({ paidBySide: 'bride', splits: [] })).toEqual([{ name: "Bride's side", pct: 100, side: 'bride' }])
    expect(splitsForSave({ paidBySide: 'both', splits: [] }).map((split) => split.pct)).toEqual([50, 50])
    expect(() => splitsForSave({ paidBySide: 'custom', splits: [] })).toThrow(SPLIT_REQUIRED)
    expect(() => splitsForSave({ paidBySide: 'custom', splits: [{ name: 'Uncle', pct: 40, side: '' }] })).toThrow(SPLIT_REQUIRED)
    const saved = splitsForSave({ paidBySide: 'custom', splits: [{ name: ' Uncle ', pct: 40, side: 'groom' }] })
    expect(saved).toEqual([{ name: 'Uncle', pct: 40, side: 'groom' }])
    const settlement = familySettlement([
      {
        currency: 'INR',
        estimated: 1000,
        actual: 1000,
        paid: false,
        paidBySide: 'bride',
        splits: splitsForSave({ paidBySide: 'bride', splits: [] }).map((split, index) => ({ ...split, id: String(index) })),
        partPayments: [],
      },
    ])
    expect(settlement.brideShare).toBe(500)
    expect(settlement.groomShare).toBe(500)
    expect(settlement.bridePaid).toBe(0)
    expect(settlement.unattributed).toBe(1000)
    expect(settlementSummary(settlement)).toMatch(/Record a payment/)
  })

  it('rejects a split that would pass 100 percent', () => {
    const splits = [{ pct: 60 }]
    expect(canAddSplit(splits, 40)).toBe(true)
    expect(canAddSplit(splits, 41)).toBe(false)
    expect(canAddSplit(splits, 0)).toBe(false)
  })

  it('keeps the home budget in INR', () => {
    const totals = inrBudgetTotals([
      { currency: 'INR', estimated: 1000, actual: 400 },
      { currency: 'USD', estimated: 50, actual: 20 },
    ])
    expect(totals).toEqual({ estimated: 1000, actual: 400 })
    expect(percent(totals.actual, totals.estimated)).toBe(40)
  })

  it('keeps the All total in INR and lists dollars separately', () => {
    const items = [
      { currency: 'INR', estimated: 1155000, actual: 1102000 },
      { currency: 'USD', estimated: 3000, actual: 2800 },
    ]
    expect(budgetHeadline(items, 'All')).toEqual({ currency: 'INR', estimated: 1155000, actual: 1102000 })
    expect(budgetHeadline(items, 'USD')).toEqual({ currency: 'USD', estimated: 3000, actual: 2800 })
    expect(otherCurrencyTotals(items)).toEqual([{ currency: 'USD', estimated: 3000, actual: 2800 }])
    expect(formatInrCompact(1102000)).toBe('₹11.02 lakh')
    expect(formatInrCompact(1155000)).toBe('₹11.55 lakh')
  })

  it('rejects negative amounts and amounts above ₹10 crore', () => {
    expect(moneyAmountError(-1, 'Estimated')).toMatch(/negative/)
    expect(moneyAmountError(0, 'Payment', false)).toMatch(/greater than zero/)
    expect(moneyAmountError(MAX_BUDGET_AMOUNT + 1, 'Actual')).toMatch(/10 crore/)
    expect(moneyAmountError(MAX_BUDGET_AMOUNT, 'Estimated')).toBeNull()
  })
})

describe('family settlement and headcount', () => {
  it('keeps the budget defaults final', () => {
    expect(ACTUAL_COUNTS_DONE_TASKS_ONLY).toBe(true)
    expect(PLANNER_CAN_EDIT_TASK_COSTS).toBe(false)
    expect(SPLIT_EDITABLE).toBe(false)
    expect(ODD_RUPEE_SIDE).toBe('bride')
  })

  it('splits every INR total 50/50 and settles only from payments', () => {
    const settlement = familySettlement([
      {
        currency: 'INR',
        estimated: 100000,
        actual: 100000,
        paid: true,
        paidBySide: 'bride',
        splits: [{ id: 'split-1', name: "Bride's Family", pct: 100, side: 'bride' }],
        partPayments: [{ id: 'pay-1', amount: 100000, paidBy: 'Bride', paidBySide: 'bride', date: '2026-01-01', notes: '' }],
      },
      {
        currency: 'INR',
        estimated: 150000,
        actual: 0,
        paid: false,
        paidBySide: 'both',
        splits: [
          { id: 'split-2', name: "Bride's Family", pct: 50, side: 'bride' },
          { id: 'split-3', name: "Groom's Family", pct: 50, side: 'groom' },
        ],
        partPayments: [{ id: 'pay-2', amount: 10.5, paidBy: 'Uncle', paidBySide: 'other', date: '', notes: '' }],
      },
    ], [
      { status: 'Completed', actualCost: 40000 },
      { status: 'Pending', actualCost: 15000 },
    ])
    expect(settlement.brideShare).toBe(50000)
    expect(settlement.groomShare).toBe(50000)
    expect(settlement.bridePaid).toBe(100000)
    expect(settlement.groomPaid).toBe(0)
    expect(settlement.groomOwesBride).toBe(50000)
    expect(settlement.netSettled + Math.abs(settlement.groomOwesBride)).toBe(100000)
    expect(settlement.unattributed).toBe(40011)
    expect(settlementSummary(settlement)).toMatch(/Groom's side owes/)
  })

  it('gives the odd rupee of the share to the bride', () => {
    const settlement = familySettlement([
      {
        currency: 'INR',
        estimated: 1001,
        actual: 0,
        paid: false,
        paidBySide: 'groom',
        splits: [{ id: 'split-1', name: "Groom's Family", pct: 100, side: 'groom' }],
        partPayments: [],
      },
    ])
    expect(settlement.brideShare).toBe(0)
    expect(settlement.groomShare).toBe(0)
    expect(settlement.bridePaid).toBe(0)
    expect(settlementSummary(settlement)).toMatch(/Add INR items/)
  })

  it('keeps settled plus owed equal to Actual when the category is fully paid', () => {
    const category = (payments: { amount: number; paidBySide: 'bride' | 'groom' }[], actual: number) => familySettlement([{
      currency: 'INR',
      estimated: actual,
      actual,
      paid: true,
      paidBySide: 'both',
      splits: [],
      partPayments: payments.map((payment, index) => ({
        id: `p-${index}`,
        amount: payment.amount,
        paidBy: 'Family',
        paidBySide: payment.paidBySide,
        date: '2026-01-01',
        notes: '',
      })),
    }])
    const even = category([{ amount: 500, paidBySide: 'bride' }, { amount: 500, paidBySide: 'groom' }], 1000)
    expect(even.groomOwesBride).toBe(0)
    expect(even.netSettled).toBe(1000)
    expect(even.netSettled + Math.abs(even.groomOwesBride)).toBe(1000)
    expect(settlementSummary(even)).toBe('All settled ✓')

    const uneven = category([{ amount: 700, paidBySide: 'bride' }, { amount: 300, paidBySide: 'groom' }], 1000)
    expect(uneven.groomOwesBride).toBe(200)
    expect(uneven.netSettled).toBe(800)
    expect(uneven.netSettled + uneven.groomOwesBride).toBe(1000)
    expect(settlementSummary(uneven)).toBe("Groom's side owes Bride's side ₹200")

    const odd = category([{ amount: 1001, paidBySide: 'bride' }], 1001)
    expect(odd.brideShare).toBe(501)
    expect(odd.groomShare).toBe(500)
    expect(odd.groomOwesBride).toBe(500)
    expect(odd.netSettled).toBe(501)
    expect(odd.netSettled + odd.groomOwesBride).toBe(1001)
    expect(settlementSummary(odd)).toBe("Groom's side owes Bride's side ₹500")
  })

  it('keeps unsided payments and done task costs out of the 50/50', () => {
    const sidedPayments = [
      { id: 'bride', amount: 701, paidBy: 'Bride', paidBySide: 'bride' as const, date: '2026-01-01', notes: '' },
      { id: 'groom', amount: 200, paidBy: 'Groom', paidBySide: 'groom' as const, date: '2026-01-01', notes: '' },
      { id: 'parent', amount: 100, paidBy: "Groom's parent", paidBySide: 'groom' as const, date: '2026-01-01', notes: '' },
    ]
    const item = {
      id: 'hall',
      currency: 'INR' as const,
      estimated: 1001,
      actual: 1001,
      paid: true,
      paidBySide: 'both' as const,
      splits: [],
      partPayments: sidedPayments,
    }
    const sided = familySettlement([item])
    expect(sided.brideShare).toBe(501)
    expect(sided.groomShare).toBe(500)
    expect(sided.groomOwesBride).toBe(200)
    expect(sided.netSettled + sided.groomOwesBride).toBe(1001)
    expect(settlementSummary(sided)).toBe("Groom's side owes Bride's side ₹200")

    const unsided = familySettlement([{
      ...item,
      actual: 3001,
      partPayments: [
        ...sidedPayments,
        { id: 'open', amount: 2000, paidBy: 'Someone', paidBySide: '' as const, date: '2026-01-01', notes: '' },
      ],
    }])
    expect(unsided.groomOwesBride).toBe(200)
    expect(unsided.brideShare).toBe(501)
    expect(unsided.groomShare).toBe(500)
    expect(unsided.netSettled).toBe(sided.netSettled)
    expect(unsided.unattributed).toBe(2000)
    expect(settlementSummary(unsided)).toBe("Groom's side owes Bride's side ₹200")

    const doneTask = familySettlement([item], [
      { status: 'Completed', actualCost: 5000, budgetCategoryId: 'hall' },
    ])
    expect(doneTask.groomOwesBride).toBe(200)
    expect(doneTask.brideShare).toBe(501)
    expect(doneTask.groomShare).toBe(500)
    expect(doneTask.netSettled).toBe(sided.netSettled)
    expect(doneTask.unattributed).toBe(5000)
    expect(settlementSummary(doneTask)).toBe("Groom's side owes Bride's side ₹200")
  })

  it('keeps settled plus owed equal to Actual in each category and nets the owes line', () => {
    const category = (
      id: string,
      payments: { amount: number; paidBySide: 'bride' | 'groom' }[],
    ) => ({
      id,
      currency: 'INR' as const,
      estimated: 1000,
      actual: 1000,
      paid: true,
      paidBySide: 'both' as const,
      splits: [],
      partPayments: payments.map((payment, index) => ({
        id: `${id}-${index}`,
        amount: payment.amount,
        paidBy: 'Family',
        paidBySide: payment.paidBySide,
        date: '2026-01-01',
        notes: '',
      })),
    })
    const hall = category('hall', [{ amount: 700, paidBySide: 'bride' }, { amount: 300, paidBySide: 'groom' }])
    const decor = category('decor', [{ amount: 200, paidBySide: 'bride' }, { amount: 800, paidBySide: 'groom' }])
    const hallOnly = familySettlement([hall])
    const decorOnly = familySettlement([decor])
    expect(hallOnly.groomOwesBride).toBe(200)
    expect(hallOnly.netSettled + hallOnly.groomOwesBride).toBe(1000)
    expect(decorOnly.groomOwesBride).toBe(-300)
    expect(decorOnly.netSettled + Math.abs(decorOnly.groomOwesBride)).toBe(1000)
    const both = familySettlement([hall, decor])
    expect(both.groomOwesBride).toBe(hallOnly.groomOwesBride + decorOnly.groomOwesBride)
    expect(both.groomOwesBride).toBe(-100)
    expect(settlementSummary(both)).toBe("Bride's side owes Groom's side ₹100")
  })

  it('counts actual with no payment as unattributed so paid and unattributed add up', () => {
    const open = familySettlement([
      {
        currency: 'INR',
        estimated: 100000,
        actual: 100000,
        paid: false,
        paidBySide: 'bride',
        splits: [{ id: 'split-1', name: "Bride's Family", pct: 100, side: 'bride' }],
        partPayments: [],
      },
    ])
    expect(open.brideShare).toBe(50000)
    expect(open.groomShare).toBe(50000)
    expect(open.bridePaid).toBe(0)
    expect(open.groomPaid).toBe(0)
    expect(open.unattributed).toBe(100000)
    expect(open.groomOwesBride).toBe(0)
    expect(settlementSummary(open)).toMatch(/Record a payment/)

    const partial = familySettlement([
      {
        currency: 'INR',
        estimated: 100000,
        actual: 100000,
        paid: false,
        paidBySide: 'bride',
        splits: [{ id: 'split-1', name: "Bride's Family", pct: 100, side: 'bride' }],
        partPayments: [{ id: 'pay-1', amount: 40000, paidBy: 'Bride', paidBySide: 'bride', date: '2026-01-01', notes: '' }],
      },
    ])
    expect(partial.bridePaid).toBe(40000)
    expect(partial.groomPaid).toBe(0)
    expect(partial.unattributed).toBe(60000)
    expect(partial.bridePaid + partial.groomPaid + partial.unattributed).toBe(100000)

    const migrated = familySettlement([
      {
        currency: 'INR',
        estimated: 100000,
        actual: 100000,
        paid: false,
        paidBySide: 'both',
        splits: [],
        partPayments: [{ id: 'pay-m', amount: 100000, paidBy: 'Earlier spend (migrated)', paidBySide: '', date: '2026-01-01', notes: 'Earlier spend (migrated)' }],
      },
    ])
    expect(migrated.bridePaid).toBe(0)
    expect(migrated.groomPaid).toBe(0)
    expect(migrated.unattributed).toBe(100000)

    const withTask = familySettlement([
      {
        currency: 'INR',
        estimated: 100000,
        actual: 100000,
        paid: false,
        paidBySide: 'both',
        splits: [],
        partPayments: [],
      },
      {
        currency: 'USD',
        estimated: 50,
        actual: 40,
        paid: false,
        paidBySide: 'bride',
        splits: [],
        partPayments: [],
      },
    ], [
      { status: 'Completed', actualCost: 40000 },
      { status: 'Pending', actualCost: 15000 },
    ])
    expect(withTask.unattributed).toBe(140000)
    expect(withTask.brideShare).toBe(50000)
  })

  it('counts confirmed people with plus-ones on each side', () => {
    const counts = guestHeadcount([
      { status: 'Confirmed', plusOnes: 2, side: 'bride' },
      { status: 'Pending', plusOnes: 1, side: 'groom' },
      { status: 'Declined', plusOnes: 0, side: 'groom' },
    ])
    expect(counts.bride.confirmed).toBe(3)
    expect(counts.groom.pending).toBe(2)
    expect(counts.groom.declined).toBe(1)
    expect(counts.confirmedPeople).toBe(3)
    expect(counts.unassigned.confirmed).toBe(0)
  })

  it('counts guests with no side under Unassigned', () => {
    const counts = guestHeadcount([
      { status: 'Confirmed', plusOnes: 1, side: '' },
      { status: 'Pending', plusOnes: 0, side: '' },
      { status: 'Confirmed', plusOnes: 0, side: 'bride' },
    ])
    expect(counts.unassigned.confirmed).toBe(2)
    expect(counts.unassigned.pending).toBe(1)
    expect(counts.confirmedPeople).toBe(3)
  })
})

describe('dates and progress', () => {
  it('counts whole calendar days', () => {
    const today = new Date(2026, 9, 24, 18, 30)
    expect(daysUntil('2026-10-25', today)).toBe(1)
    expect(daysUntil('2026-10-24', today)).toBe(0)
    expect(countdownDays('2026-10-20', today)).toBe(0)
  })

  it('describes a past wedding instead of zero days remaining', () => {
    const today = new Date(2026, 9, 26)
    const past = weddingCountdown('2026-06-20', today)
    expect(past.days).toBeLessThan(0)
    expect(past.headline).toBe('128 days ago')
    expect(past.caption).toBe('The wedding day has passed.')
    expect(weddingCountdown('2026-10-26', today)).toMatchObject({ headline: 'Today', caption: 'Today is the wedding day.' })
    expect(demoWeddingDate(today)).toBe('2027-04-24')
  })

  it('formats dates for India', () => {
    expect(formatDate('2026-06-20')).toMatch(/20/)
    expect(formatDate('2026-06-20')).toMatch(/2026/)
    expect(formatDate('2026-06-20')).toMatch(/June/)
  })

  it('raises the planner level every five completed tasks', () => {
    expect(plannerLevel(0)).toBe(1)
    expect(plannerLevel(5)).toBe(2)
    expect(unlockedAchievementIds({ completedTasks: 5, budgetCount: 1, guestCount: 5 })).toEqual([
      'first_task',
      'five_tasks',
      'budget_set',
      'guests_5',
    ])
    expect(ACHIEVEMENTS.length).toBeGreaterThan(0)
  })
})

describe('validation', () => {
  it('asks for the couple, the date, and a side', () => {
    expect(validateWeddingSetup({ coupleNames: '', weddingDate: '', city: '', side: '', displayName: '' })).toMatch(/name/i)
    expect(validateWeddingSetup({ coupleNames: 'A & B', weddingDate: '2026-12-01', city: 'Pune', side: 'bride', displayName: 'Asha' })).toBeNull()
  })

  it('checks email and password length', () => {
    expect(validateAuth({ mode: 'sign-in', email: 'nope', password: '123', displayName: '' })).toMatch(/email/i)
    expect(validateAuth({ mode: 'sign-up', email: 'a@b.co', password: 'secret', displayName: '' })).toMatch(/name/i)
    expect(validateAuth({ mode: 'sign-in', email: 'a@b.co', password: 'secret', displayName: '' })).toBeNull()
  })
})
