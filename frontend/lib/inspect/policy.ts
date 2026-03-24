export interface ApprovalGate {
  gateType: string
  requiredRole: string
  reason: string
  score: number
}

export interface PolicyExecutionCaps {
  allowDestructive: boolean
  requireHumanReview: boolean
  allowProductionWrites: boolean
  allowAutoPr: boolean
  maxPassesOverride: number
  freshEyesRequired: boolean
  requiredTestProfiles: string[]
}

export interface PolicyInput {
  title: string
  prompt: string
  changedPaths?: string[]
  intentType?: string
  requestedByPersona?: string
  sourceType?: string
}

export interface PolicyEvaluation {
  requiresApproval: boolean
  gates: ApprovalGate[]
  riskFlags: string[]
  riskScore: number
  executionCaps: PolicyExecutionCaps
  policyVersion: string
}

interface PolicyRule {
  flag: string
  score: number
  pattern?: RegExp
  pathPattern?: RegExp
  gate?: Omit<ApprovalGate, 'score'>
}

const POLICY_VERSION = 'inspect-policy-v3'

const HIGH_RISK_RULES: PolicyRule[] = [
  {
    pattern: /\b(migration|schema|sql|rls|policy)\b/i,
    gate: {
      gateType: 'database_change',
      requiredRole: 'full_access',
      reason: 'Database or RLS changes require explicit review.',
    },
    flag: 'database',
    score: 35,
  },
  {
    pattern: /\b(auth|authentication|permission|security|token|session)\b/i,
    gate: {
      gateType: 'security_change',
      requiredRole: 'full_access',
      reason: 'Auth and security changes must be approved before execution.',
    },
    flag: 'security',
    score: 35,
  },
  {
    pattern: /\b(finance|payment|invoice|contract|billing)\b/i,
    gate: {
      gateType: 'finance_change',
      requiredRole: 'finance',
      reason: 'Finance-domain changes require finance reviewer approval.',
    },
    flag: 'finance',
    score: 30,
  },
  {
    pattern: /\b(delete|drop|truncate|remove\s+table|destroy)\b/i,
    gate: {
      gateType: 'destructive_change',
      requiredRole: 'full_access',
      reason: 'Potentially destructive changes require manual approval.',
    },
    flag: 'destructive',
    score: 40,
  },
  {
    pattern: /\b(customer[-_\s]?visible|ui|frontend|dashboard|design)\b/i,
    flag: 'customer_visible',
    score: 15,
  },
  {
    pathPattern: /^frontend\/supabase\/migrations\//i,
    gate: {
      gateType: 'database_change',
      requiredRole: 'full_access',
      reason: 'Database migration paths require explicit review.',
    },
    flag: 'database',
    score: 35,
  },
  {
    pathPattern: /^frontend\/app\/api\/auth\//i,
    gate: {
      gateType: 'security_change',
      requiredRole: 'full_access',
      reason: 'Auth API changes require explicit security approval.',
    },
    flag: 'security',
    score: 35,
  },
]

function normalizeInput(inputOrTitle: PolicyInput | string, maybePrompt?: string): PolicyInput {
  if (typeof inputOrTitle === 'string') {
    return {
      title: inputOrTitle,
      prompt: maybePrompt ?? '',
    }
  }
  return inputOrTitle
}

function buildExecutionCaps(riskFlags: Set<string>, riskScore: number, requiresApproval: boolean): PolicyExecutionCaps {
  const allowDestructive = !riskFlags.has('destructive')
  const allowProductionWrites = !riskFlags.has('destructive') && !riskFlags.has('security')
  const requireHumanReview = requiresApproval || riskScore >= 40
  const allowAutoPr = !riskFlags.has('destructive') && !riskFlags.has('security')
  const maxPassesOverride = riskFlags.has('security') || riskFlags.has('destructive') || riskFlags.has('finance') ? 2 : 3
  const requiredTestProfiles = ['lint', 'typecheck', 'unit_tests', 'build']
  if (riskFlags.has('customer_visible')) {
    requiredTestProfiles.push('playwright_smoke')
  }

  return {
    allowDestructive,
    allowProductionWrites,
    requireHumanReview,
    allowAutoPr,
    maxPassesOverride,
    freshEyesRequired: true,
    requiredTestProfiles,
  }
}

export function evaluateTaskPolicy(inputOrTitle: PolicyInput | string, maybePrompt?: string): PolicyEvaluation {
  const input = normalizeInput(inputOrTitle, maybePrompt)
  const text = `${input.title}\n${input.prompt}`
  const gates: ApprovalGate[] = []
  const riskFlags = new Set<string>()
  let riskScore = 0
  const changedPaths = input.changedPaths ?? []

  for (const rule of HIGH_RISK_RULES) {
    const textMatch = rule.pattern ? rule.pattern.test(text) : false
    const pathMatch = rule.pathPattern ? changedPaths.some((entry) => rule.pathPattern?.test(entry)) : false
    if (!textMatch && !pathMatch) continue

    const alreadyAdded = gates.some(
      (gate) => rule.gate && gate.gateType === rule.gate.gateType && gate.requiredRole === rule.gate.requiredRole,
    )

    if (!alreadyAdded && rule.gate) {
      gates.push({
        ...rule.gate,
        score: rule.score,
      })
    }

    riskFlags.add(rule.flag)
    riskScore += rule.score
  }

  if (input.intentType === 'security') {
    if (!gates.some((gate) => gate.gateType === 'security_change')) {
      gates.push({
        gateType: 'security_change',
        requiredRole: 'full_access',
        reason: 'Security-intent requests require security approval.',
        score: 35,
      })
    }
    riskFlags.add('security')
    riskScore += 20
  }

  if (input.requestedByPersona && input.requestedByPersona !== 'engineering') {
    riskFlags.add('cross_persona')
    riskScore += 5
  }

  riskScore = Math.min(100, riskScore)
  const requiresApproval = gates.length > 0 || riskScore >= 70

  if (requiresApproval && gates.length === 0) {
    gates.push({
      gateType: 'manual_review',
      requiredRole: 'operations',
      reason: 'High-risk requests require manual review.',
      score: riskScore,
    })
  }

  return {
    requiresApproval,
    gates,
    riskFlags: Array.from(riskFlags),
    riskScore,
    executionCaps: buildExecutionCaps(riskFlags, riskScore, requiresApproval),
    policyVersion: POLICY_VERSION,
  }
}

export function simulatePolicy(input: PolicyInput): PolicyEvaluation {
  return evaluateTaskPolicy(input)
}
