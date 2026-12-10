import { createClient } from '@/lib/supabase/server';
import { NextRequest, NextResponse } from 'next/server';
import { llm } from '@/lib/llm/client';
import {
  SYSTEM_PROMPT,
  createStep4Prompt,
  extractCode,
  frameworkFor,
  isImportsOnly,
} from '@/lib/llm/prompts/step4';

// Attempts per spec when the model returns only imports or no code at all.
const STEP4_MAX_ATTEMPTS = 2;

type TestCaseRow = {
  id: string;
  test_case_name: string;
  test_code: string;
  programming_language: string;
  step3_test_specifications?: {
    test_id: string;
    test_description: string;
    expected_outcome: string;
  } | null;
};

function toFrontend(tc: TestCaseRow) {
  const spec = tc.step3_test_specifications;
  return {
    id: tc.id,
    test_case_id: tc.id,
    title: tc.test_case_name,
    description: spec
      ? `${spec.test_description}\nExpected: ${spec.expected_outcome}`
      : tc.test_case_name,
    code: tc.test_code,
    language: tc.programming_language,
    dependencies: [],
    setup_instructions: '',
  };
}

const TEST_CASE_SELECT =
  '*, step3_test_specifications:test_spec_id(test_id, test_description, expected_outcome)';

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

    // Get test specifications from Step 3
    const { data: testSpecs, error: specsError } = await supabase
      .from('step3_test_specifications')
      .select('*')
      .eq('assessment_id', assessmentId);

    if (specsError || !testSpecs || testSpecs.length === 0) {
      return NextResponse.json(
        { error: 'No test specifications found' },
        { status: 400 }
      );
    }

    // Get uploaded files
    const { data: files, error: filesError } = await supabase
      .from('uploaded_files')
      .select('*')
      .eq('assessment_id', assessmentId)
      .order('uploaded_at', { ascending: false });

    if (filesError || !files || files.length === 0) {
      return NextResponse.json(
        { error: 'No files uploaded' },
        { status: 400 }
      );
    }

    // Use the most recently uploaded file
    const latestFile = files[0];
    const codeContext = latestFile.file_path;
    const detectedLanguage = latestFile.file_type;

    // One LLM call per spec: small local models cannot write several complete
    // test classes inside one JSON reply (they stop after the imports).
    const testCasesToInsert = [];
    for (const spec of testSpecs) {
      const prompt = createStep4Prompt(
        {
          testId: spec.test_id,
          testDescription: spec.test_description,
          expectedOutcome: spec.expected_outcome,
          testMethod: spec.test_method,
        },
        codeContext,
        detectedLanguage
      );

      let code = '';
      for (let attempt = 1; attempt <= STEP4_MAX_ATTEMPTS; attempt++) {
        const llmResponse = await llm.generate(
          [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
          { temperature: attempt === 1 ? 0.3 : 0.6, maxTokens: 1500 }
        );
        code = extractCode(llmResponse.content);
        if (code && !isImportsOnly(code)) break;
      }

      if (!code || isImportsOnly(code)) {
        return NextResponse.json(
          { error: `Failed to generate complete test code for ${spec.test_id}` },
          { status: 500 }
        );
      }

      testCasesToInsert.push({
        assessment_id: assessmentId,
        test_spec_id: spec.id,
        test_case_name: spec.test_id,
        test_code: code,
        programming_language: detectedLanguage,
        file_path: null,
      });
    }

    // Replace existing test cases only after every spec has been generated
    await supabase
      .from('step4_test_cases')
      .delete()
      .eq('assessment_id', assessmentId);

    const { error: insertError } = await supabase
      .from('step4_test_cases')
      .insert(testCasesToInsert);

    if (insertError) {
      return NextResponse.json({ error: insertError.message }, { status: 500 });
    }

    // Fetch the saved test cases with IDs and their linked specifications
    const { data: savedTestCases } = await supabase
      .from('step4_test_cases')
      .select(TEST_CASE_SELECT)
      .eq('assessment_id', assessmentId);

    const transformedTestCases = (savedTestCases as TestCaseRow[] | null)?.map(toFrontend) || [];

    return NextResponse.json({
      test_cases: transformedTestCases,
      language: detectedLanguage,
      framework: frameworkFor(detectedLanguage),
      total_tests: transformedTestCases.length,
    });
  } catch (error: any) {
    console.error('Step 4 API error:', error);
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

    // Get test cases
    const { data: testCases, error: testError } = await supabase
      .from('step4_test_cases')
      .select(TEST_CASE_SELECT)
      .eq('assessment_id', assessmentId);

    if (testError) {
      return NextResponse.json({ error: testError.message }, { status: 500 });
    }

    // Get uploaded files
    const { data: files } = await supabase
      .from('uploaded_files')
      .select('id, file_name, file_type, file_size, uploaded_at')
      .eq('assessment_id', assessmentId)
      .order('uploaded_at', { ascending: false });

    const transformedTestCases = (testCases as TestCaseRow[] | null)?.map(toFrontend) || [];

    return NextResponse.json({ 
      test_cases: transformedTestCases,
      uploaded_files: files || [],
    });
  } catch (error: any) {
    console.error('Step 4 GET API error:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
