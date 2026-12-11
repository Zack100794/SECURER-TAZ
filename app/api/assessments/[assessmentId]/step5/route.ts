import { createClient } from '@/lib/supabase/server';
import { NextRequest, NextResponse } from 'next/server';
import { llm } from '@/lib/llm/client';
import { SYSTEM_PROMPT, createStep5Prompt, Step5ResponseSchema } from '@/lib/llm/prompts/step5';

interface SubmittedResult {
  test_case_id: string;
  status: 'passed' | 'failed';
  execution_time_ms?: number;
  error_message?: string;
  output?: string;
}

type ReportRow = { report_markdown: string | null; created_at: string; updated_at?: string | null };

function toFrontendReport(row: ReportRow) {
  return {
    markdown_report: row.report_markdown || '',
    created_at: row.updated_at || row.created_at,
  };
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ assessmentId: string }> }
) {
  try {
    const supabase = await createClient();
    
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { assessmentId } = await params;
    const body = await request.json();
    const submitted: SubmittedResult[] = Array.isArray(body.test_results)
      ? body.test_results.filter((r: SubmittedResult) => r && r.test_case_id)
      : [];

    if (submitted.length === 0) {
      return NextResponse.json(
        { error: 'Test results required: add at least one result for a Step 4 test case' },
        { status: 400 }
      );
    }

    // Link each result to its Step 4 test case, Step 3 spec and Step 2 requirement,
    // so the analysis knows what each test was supposed to verify.
    const { data: testCases } = await supabase
      .from('step4_test_cases')
      .select(
        'id, test_case_name, step3_test_specifications:test_spec_id(test_description, expected_outcome, step2_requirements:requirement_id(requirement_text))'
      )
      .eq('assessment_id', assessmentId);
    const testCaseById = new Map((testCases as any[] | null)?.map((tc) => [tc.id, tc]) ?? []);

    const testResults = submitted
      .map((r) => {
        const tc = testCaseById.get(r.test_case_id);
        const spec = tc?.step3_test_specifications;
        return [
          `Test ${tc?.test_case_name ?? r.test_case_id}: ${r.status.toUpperCase()}`,
          spec?.step2_requirements?.requirement_text && `  Requirement: ${spec.step2_requirements.requirement_text}`,
          spec?.test_description && `  Verifies: ${spec.test_description}`,
          spec?.expected_outcome && `  Expected: ${spec.expected_outcome}`,
          r.error_message && `  Error: ${r.error_message}`,
          r.output && `  Output: ${r.output.substring(0, 500)}`,
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n\n');

    const passedCount = submitted.filter((r) => r.status === 'passed').length;
    const failedCount = submitted.length - passedCount;

    // Get selected requirements from Step 2
    const { data: requirements, error: reqError } = await supabase
      .from('step2_requirements')
      .select('*')
      .eq('assessment_id', assessmentId)
      .eq('is_selected', true);

    if (reqError || !requirements) {
      return NextResponse.json({ error: reqError?.message }, { status: 500 });
    }

    // Get selected regulation name
    const { data: step1Data } = await supabase
      .from('step1_regulation_analysis')
      .select('selected_regulation')
      .eq('assessment_id', assessmentId)
      .single();

    const regulationName = step1Data?.selected_regulation || 'Selected Standard';

    // Format requirements for LLM
    const formattedRequirements = requirements.map((req) => ({
      text: req.requirement_text,
      category: req.category,
    }));

    // Generate vulnerability analysis using LLM
    const prompt = createStep5Prompt(testResults, formattedRequirements, regulationName);
    const llmResponse = await llm.generateStructured(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      Step5ResponseSchema,
      // ~2500 tokens stays well under Node fetch's 300s limit on a CPU-only model
      { temperature: 0.7, maxTokens: 2500 }
    );

    if (!llmResponse.parsed) {
      return NextResponse.json(
        { error: 'Failed to generate analysis' },
        { status: 500 }
      );
    }

    // Facts we can compute should not be left to the model
    const analysis = { ...llmResponse.parsed };
    analysis.compliancePercentage = Math.round((passedCount / submitted.length) * 100);
    if (failedCount === 0) {
      analysis.overallStatus = 'compliant';
    } else if (analysis.overallStatus === 'compliant') {
      analysis.overallStatus = 'partial';
    }

    // Generate markdown report
    const markdownReport = generateMarkdownReport(analysis, regulationName, passedCount, failedCount);

    // Save to database
    const { data: savedReport, error: saveError } = await supabase
      .from('step5_final_report')
      .upsert(
        {
          assessment_id: assessmentId,
          overall_status: analysis.overallStatus,
          vulnerabilities: analysis.vulnerabilities,
          recommendations: analysis.recommendations,
          risk_score: analysis.riskScore,
          report_markdown: markdownReport,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'assessment_id' }
      )
      .select('report_markdown, created_at, updated_at')
      .single();

    if (saveError) {
      return NextResponse.json({ error: saveError.message }, { status: 500 });
    }

    // Update assessment to completed
    await supabase
      .from('assessments')
      .update({
        current_step: 5,
        status: 'completed',
        completed_at: new Date().toISOString(),
      })
      .eq('id', assessmentId);

    return NextResponse.json({
      ...analysis,
      report: toFrontendReport(savedReport as ReportRow),
    });
  } catch (error: any) {
    console.error('Step 5 API error:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ assessmentId: string }> }
) {
  try {
    const supabase = await createClient();
    
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { assessmentId } = await params;

    const { data, error } = await supabase
      .from('step5_final_report')
      .select('*')
      .eq('assessment_id', assessmentId)
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // If no report exists yet, return empty report structure
    if (!data) {
      return NextResponse.json({ report: null });
    }

    return NextResponse.json({ report: toFrontendReport(data as ReportRow) });
  } catch (error: any) {
    console.error('Step 5 GET API error:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

function generateMarkdownReport(
  data: any,
  regulationName: string,
  passedCount: number,
  failedCount: number
): string {
  const statusEmoji = {
    compliant: '✅',
    non_compliant: '❌',
    partial: '⚠️',
  };

  return `# Cybersecurity Compliance Report

**Regulation:** ${regulationName}  
**Status:** ${statusEmoji[data.overallStatus as keyof typeof statusEmoji]} ${data.overallStatus.replace('_', ' ').toUpperCase()}  
**Risk Score:** ${data.riskScore}/100  
**Compliance:** ${data.compliancePercentage}%  
**Date:** ${new Date().toLocaleDateString()}

---

## Executive Summary

${data.summary}

---

## Vulnerabilities Identified

${data.vulnerabilities.length > 0 ? data.vulnerabilities.map((v: any, i: number) => `
### ${i + 1}. ${v.title} [${v.id}]

**Severity:** ${v.severity.toUpperCase()}  
**Affected Requirement:** ${v.affectedRequirement}  
${v.cveId ? `**CVE ID:** ${v.cveId}` : ''}

**Description:** ${v.description}

**Recommendation:** ${v.recommendation}

---
`).join('\n') : 'No vulnerabilities identified.'}

## Recommendations

${data.recommendations.map((r: any, i: number) => `
### ${i + 1}. ${r.title}

**Priority:** ${r.priority.replace('_', ' ').toUpperCase()}  
**Effort:** ${r.effort.toUpperCase()}

${r.description}

---
`).join('\n')}

## Compliance Statistics

- **Overall Compliance:** ${data.compliancePercentage}%
- **Tests Passed:** ${passedCount} / ${passedCount + failedCount}
- **Tests Failed:** ${failedCount}
- **Risk Score:** ${data.riskScore}/100
- **Critical Issues:** ${data.vulnerabilities.filter((v: any) => v.severity === 'critical').length}
- **High Issues:** ${data.vulnerabilities.filter((v: any) => v.severity === 'high').length}
- **Medium Issues:** ${data.vulnerabilities.filter((v: any) => v.severity === 'medium').length}
- **Low Issues:** ${data.vulnerabilities.filter((v: any) => v.severity === 'low').length}

---

*Report generated by Securer - Cybersecurity Compliance Assessment Platform*
`;
}
