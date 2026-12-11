import { createClient } from '@/lib/supabase/server';
import { NextRequest, NextResponse } from 'next/server';
import { llm } from '@/lib/llm/client';
import { SYSTEM_PROMPT, createStep2Prompt, Step2ResponseSchema } from '@/lib/llm/prompts/step2';

interface Step2Requirement {
  id: string;
  requirement_id: string;
  title: string;
  description: string;
  category: string;
  priority: string;
  is_selected: boolean;
}

interface Step2RequirementRow {
  id: string;
  standard_clause: string | null;
  requirement_text: string;
  category: string;
  priority: string | null;
  is_selected: boolean;
}

const generationsInProgress = new Map<string, Promise<Step2Requirement[]>>();

function transformRequirements(rows: Step2RequirementRow[] | null): Step2Requirement[] {
  return rows?.map((row) => ({
    id: row.id,
    requirement_id: row.standard_clause || '',
    title: row.requirement_text.substring(0, 100),
    description: row.requirement_text,
    category: row.category,
    priority: row.priority || 'medium',
    is_selected: row.is_selected,
  })) || [];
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

    const { data: existingRequirements, error: existingError } = await supabase
      .from('step2_requirements')
      .select('*')
      .eq('assessment_id', assessmentId)
      .order('category', { ascending: true });

    if (existingError) {
      return NextResponse.json({ error: existingError.message }, { status: 500 });
    }

    if (existingRequirements?.length) {
      return NextResponse.json({
        requirements: transformRequirements(existingRequirements),
        totalCount: existingRequirements.length,
      });
    }

    // Get selected regulation from Step 1
    const { data: step1Data, error: step1Error } = await supabase
      .from('step1_regulation_analysis')
      .select('*')
      .eq('assessment_id', assessmentId)
      .single();

    if (step1Error || !step1Data?.selected_regulation) {
      return NextResponse.json(
        { error: 'No regulation selected in Step 1' },
        { status: 400 }
      );
    }

    const generationKey = `${user.id}:${assessmentId}`;
    let generation = generationsInProgress.get(generationKey);

    if (!generation) {
      generation = (async () => {
        const { data: responses, error: responsesError } = await supabase
          .from('questionnaire_responses')
          .select('*, questions:question_id(*)')
          .eq('assessment_id', assessmentId);

        if (responsesError) {
          throw new Error(responsesError.message);
        }

        const userContext = responses
          ?.map((r) => `${r.questions?.question_text}: ${r.response_value}`)
          .join('\n') || '';

        const prompt = createStep2Prompt(step1Data.selected_regulation, userContext);
        const llmResponse = await llm.generateStructured(
          [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
          Step2ResponseSchema,
          { temperature: 0.7, maxTokens: 4000 }
        );

        if (!llmResponse.parsed) {
          throw new Error('Failed to generate requirements');
        }

        // Small local models often repeat items verbatim; keep the first occurrence.
        const seen = new Set<string>();
        const uniqueRequirements = llmResponse.parsed.requirements.filter((req) => {
          const key = req.text.trim().toLowerCase().replace(/\s+/g, ' ');
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        const requirementsToInsert = uniqueRequirements.map((req) => ({
          assessment_id: assessmentId,
          requirement_text: req.text,
          category: req.category,
          standard_clause: req.standardClause || null,
          priority: req.priority || 'medium',
          is_selected: false,
        }));

        const { error: insertError } = await supabase
          .from('step2_requirements')
          .insert(requirementsToInsert);

        if (insertError) {
          throw new Error(insertError.message);
        }

        const { data: savedRequirements, error: savedError } = await supabase
          .from('step2_requirements')
          .select('*')
          .eq('assessment_id', assessmentId)
          .order('category', { ascending: true });

        if (savedError) {
          throw new Error(savedError.message);
        }

        return transformRequirements(savedRequirements);
      })();
      generationsInProgress.set(generationKey, generation);
    }

    try {
      const requirements = await generation;
      return NextResponse.json({ requirements, totalCount: requirements.length });
    } finally {
      if (generationsInProgress.get(generationKey) === generation) {
        generationsInProgress.delete(generationKey);
      }
    }
  } catch (error: unknown) {
    console.error('Step 2 API error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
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
      .from('step2_requirements')
      .select('*')
      .eq('assessment_id', assessmentId)
      .order('category', { ascending: true });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ requirements: transformRequirements(data) });
  } catch (error: unknown) {
    console.error('Step 2 GET API error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
