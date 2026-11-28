import { describe, expect, it } from 'vitest'
import { assignedSideBlocks, canAddPayment, canDeleteGuestRow, canEditBudget, canEditGuestRow, canEditTaskRow, guestIncluded, guestListFilters, guestSideChoices, membershipUserId, myTasks, roleLabel, signedInAssigneeId, unassignedSideGroups } from './access.ts'

describe('recording a payment', () => {
  const payerSides = ['bride', 'groom', 'other', ''] as const

  it('follows the role and side matrix', () => {
    for (const side of payerSides) {
      expect(canAddPayment('bride', 'bride', side)).toBe(true)
      expect(canAddPayment('groom', 'groom', side)).toBe(true)
    }
    expect(canAddPayment('family', 'bride', 'bride')).toBe(true)
    expect(canAddPayment('family', 'groom', 'groom')).toBe(true)
    expect(canAddPayment('family', 'bride', 'groom')).toBe(false)
    expect(canAddPayment('family', 'groom', 'bride')).toBe(false)
    expect(canAddPayment('family', 'bride', 'other')).toBe(false)
    expect(canAddPayment('family', 'bride', '')).toBe(false)
    expect(canAddPayment('family', null, 'bride')).toBe(false)
    for (const role of ['planner', 'friend'] as const) {
      for (const side of payerSides) {
        expect(canAddPayment(role, null, side)).toBe(false)
        expect(canAddPayment(role, 'bride', side)).toBe(false)
      }
      expect(canEditBudget(role)).toBe(false)
    }
    expect(canEditBudget('family')).toBe(false)
    expect(canEditBudget('bride')).toBe(true)
    expect(canEditBudget('groom')).toBe(true)
  })
})

describe('role labels', () => {
  it('names the bride, groom, parent, friend, and planner', () => {
    expect(roleLabel('bride', 'bride')).toBe('Bride')
    expect(roleLabel('groom', 'groom')).toBe('Groom')
    expect(roleLabel('family', 'bride')).toBe("Parent · Bride's side")
    expect(roleLabel('friend', 'groom')).toBe("Friend · Groom's side")
    expect(roleLabel('planner', null)).toBe('Planner')
  })

  it('groups unassigned tasks by the side a parent can reassign', () => {
    const tasks = [
      { id: 'a', assignedTo: null, side: 'bride' as const },
      { id: 'b', assignedTo: 'friend', side: 'bride' as const },
      { id: 'c', assignedTo: null, side: 'groom' as const },
      { id: 'd', assignedTo: null, side: null },
    ]
    expect(unassignedSideGroups(tasks, 'family', 'bride').map((group) => group.label)).toEqual(["Unassigned · Bride's side"])
    expect(unassignedSideGroups(tasks, 'family', 'bride')[0]?.tasks.map((task) => task.id)).toEqual(['a'])
    expect(unassignedSideGroups(tasks, 'family', 'groom').map((group) => group.label)).toEqual(["Unassigned · Groom's side"])
    expect(unassignedSideGroups(tasks, 'bride', 'bride').map((group) => group.label)).toEqual([
      "Unassigned · Bride's side",
      "Unassigned · Groom's side",
    ])
    expect(unassignedSideGroups(tasks, 'planner', null)).toHaveLength(2)
    expect(unassignedSideGroups(tasks, 'friend', 'bride')).toEqual([])
    expect(myTasks(tasks, 'friend').map((task) => task.id)).toEqual(['b'])
    expect(myTasks(tasks, null)).toEqual([])
    expect(assignedSideBlocks(tasks).map((block) => [block.label, block.tasks.map((task) => task.id)])).toEqual([
      ["Bride's side", ['b']],
    ])
    expect(canEditTaskRow('family', 'bride', 'bride')).toBe(true)
    expect(canEditTaskRow('family', 'bride', 'groom')).toBe(false)
    expect(canEditTaskRow('family', 'bride', null)).toBe(false)
    expect(canEditTaskRow('planner', null, 'groom')).toBe(true)
    expect(canEditTaskRow('friend', 'bride', 'bride')).toBe(false)
  })

  it('counts My tasks by the auth user id, not the membership row id', () => {
    const memberRowId = 'member-row-9f3a'
    const authUserId = 'auth-user-4c2e'
    const members = [{ id: memberRowId, userId: authUserId }]
    const tasks = [
      { id: 'mine', assignedTo: authUserId },
      { id: 'row-id', assignedTo: memberRowId },
    ]
    expect(membershipUserId({ user_id: authUserId }, authUserId)).toBe(authUserId)
    expect(membershipUserId({}, authUserId)).toBe(authUserId)
    expect(membershipUserId({}, authUserId)).not.toBe('undefined')
    expect(membershipUserId({}, authUserId)).not.toBe(memberRowId)
    const userId = signedInAssigneeId({ id: memberRowId, userId: 'undefined' }, members)
    expect(userId).toBe(authUserId)
    expect(myTasks(tasks, userId).map((task) => task.id)).toEqual(['mine'])
    expect(signedInAssigneeId({ id: memberRowId, userId: authUserId }, members)).toBe(authUserId)
    expect(myTasks(tasks, signedInAssigneeId({ id: memberRowId, userId: authUserId }, members)).map((task) => task.id)).toEqual(['mine'])
  })

  it('lets family on either side edit Mutual guests and keeps Mutual deletes with the couple and planner', () => {
    expect(canEditGuestRow('family', 'bride', 'both')).toBe(true)
    expect(canEditGuestRow('family', 'groom', 'both')).toBe(true)
    expect(canEditGuestRow('family', 'bride', 'bride')).toBe(true)
    expect(canEditGuestRow('family', 'bride', 'groom')).toBe(false)
    expect(canDeleteGuestRow('family', 'bride', 'both')).toBe(false)
    expect(canDeleteGuestRow('family', 'groom', 'both')).toBe(false)
    expect(canDeleteGuestRow('family', 'groom', 'groom')).toBe(true)
    expect(canDeleteGuestRow('bride', 'bride', 'both')).toBe(true)
    expect(canDeleteGuestRow('planner', null, 'both')).toBe(true)
    expect(canEditGuestRow('friend', 'bride', 'both')).toBe(false)
    expect(canDeleteGuestRow('friend', 'bride', 'bride')).toBe(false)
    expect(guestSideChoices('family', 'bride')).toEqual(['bride', 'both'])
    expect(guestSideChoices('family', 'groom')).toEqual(['groom', 'both'])
    expect(guestSideChoices('planner', null)).toEqual(['both', 'bride', 'groom'])
    expect(guestSideChoices('friend', 'bride')).toEqual(['', 'bride', 'groom', 'both'])
    expect(guestListFilters('bride', 'bride').map((chip) => chip.label)).toEqual(["All sides", "Bride's", "Groom's", 'Mutual'])
    expect(guestListFilters('family', 'groom').map((chip) => chip.label)).toEqual(['All', "Groom's", 'Mutual'])
    expect(guestListFilters('friend', 'bride').map((chip) => chip.label)).toEqual(['All', "Bride's", 'Mutual'])
    expect(guestIncluded('friend', 'groom', 'groom', 'bride')).toBe(false)
    expect(guestIncluded('friend', 'groom', 'all', 'both')).toBe(true)
    expect(guestIncluded('friend', 'groom', 'groom', 'both')).toBe(false)
    expect(guestIncluded('friend', 'groom', 'groom', 'groom')).toBe(true)
    expect(guestIncluded('family', 'bride', 'all', 'groom')).toBe(false)
    expect(guestIncluded('family', 'bride', 'all', 'bride')).toBe(true)
    expect(guestIncluded('family', 'bride', 'bride', 'both')).toBe(false)
    expect(guestIncluded('family', 'bride', 'both', 'both')).toBe(true)
    expect(guestIncluded('planner', null, 'bride', 'bride')).toBe(true)
    expect(guestIncluded('planner', null, 'both', 'both')).toBe(true)
  })
})
