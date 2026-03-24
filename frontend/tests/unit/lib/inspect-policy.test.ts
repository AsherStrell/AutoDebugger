import { describe, expect, it } from 'vitest'
import { evaluateTaskPolicy } from '@/lib/inspect/policy'

describe('inspect policy evaluation', () => {
  it('does not require approval for low-risk prompts', () => {
    const result = evaluateTaskPolicy(
      'Fix typo in dashboard card',
      'Update copy on the customer page and keep tests passing.',
    )

    expect(result.requiresApproval).toBe(false)
    expect(result.gates).toHaveLength(0)
    expect(result.riskFlags).toContain('customer_visible')
    expect(result.riskScore).toBeGreaterThan(0)
    expect(result.policyVersion).toBe('inspect-policy-v3')
    expect(result.executionCaps.freshEyesRequired).toBe(true)
    expect(result.executionCaps.maxPassesOverride).toBeGreaterThanOrEqual(2)
  })

  it('requires approval for migration/security/finance keywords', () => {
    const result = evaluateTaskPolicy(
      'Apply migration for auth and finance permissions',
      'Create SQL migration and adjust authentication checks for billing workflow.',
    )

    expect(result.requiresApproval).toBe(true)
    expect(result.gates.some((gate) => gate.gateType === 'database_change')).toBe(true)
    expect(result.gates.some((gate) => gate.gateType === 'security_change')).toBe(true)
    expect(result.gates.some((gate) => gate.gateType === 'finance_change')).toBe(true)
    expect(result.riskFlags).toContain('database')
    expect(result.riskFlags).toContain('security')
    expect(result.riskFlags).toContain('finance')
    expect(result.riskScore).toBeGreaterThan(70)
    expect(result.executionCaps.allowProductionWrites).toBe(false)
    expect(result.executionCaps.allowAutoPr).toBe(false)
    expect(result.executionCaps.maxPassesOverride).toBe(2)
    expect(result.executionCaps.requiredTestProfiles).toContain('lint')
  })

  it('deduplicates repeated keyword hits into one gate per type', () => {
    const result = evaluateTaskPolicy(
      'SQL migration migration migration',
      'This migration updates RLS policy and schema.',
    )

    const dbGates = result.gates.filter((gate) => gate.gateType === 'database_change')
    expect(dbGates).toHaveLength(1)
  })

  it('uses path-based rules for migration files', () => {
    const result = evaluateTaskPolicy({
      title: 'Small migration',
      prompt: 'Adjust data model.',
      changedPaths: ['frontend/supabase/migrations/064_harden_inspect_control_plane.sql'],
      intentType: 'feature',
      requestedByPersona: 'engineering',
    })

    expect(result.requiresApproval).toBe(true)
    expect(result.riskFlags).toContain('database')
    expect(result.gates.some((gate) => gate.gateType === 'database_change')).toBe(true)
  })
})
