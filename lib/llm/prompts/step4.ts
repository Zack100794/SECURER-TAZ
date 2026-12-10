import { Step4ResponseSchema } from './schemas';

export const SYSTEM_PROMPT = `You are an expert software testing engineer specializing in security testing. Your role is to write complete, executable test code from test specifications.

Your test code must be:
- Complete and executable: imports, test class or module, setup, test steps and assertions
- Well-documented with clear comments
- Following testing best practices for the language and framework
- Focused on verifying the security behaviour described in the specification`;

const FRAMEWORKS: Record<string, string> = {
  python: 'pytest',
  javascript: 'Jest',
  typescript: 'Jest',
  java: 'JUnit 5',
  csharp: 'xUnit',
  'c++': 'GoogleTest',
  c: 'Unity',
  go: 'the standard testing package',
  rust: 'the built-in #[test] framework',
  ruby: 'RSpec',
};

export function frameworkFor(language: string): string {
  return FRAMEWORKS[language.toLowerCase()] ?? 'the most common testing framework for the language';
}

/**
 * Prompt for ONE test case. The code is requested as a plain fenced code block
 * rather than a JSON string: small local models write far more complete code
 * when they don't have to escape it inside JSON.
 */
export function createStep4Prompt(
  spec: { testId: string; testDescription: string; expectedOutcome: string; testMethod?: string | null },
  codeContext: string,
  language: string
): string {
  const framework = frameworkFor(language);
  const context = codeContext.length > 3000 ? `${codeContext.substring(0, 3000)}\n...` : codeContext;

  return `Write a complete ${framework} test in ${language} for this security test specification.

Test ID: ${spec.testId}
What to test: ${spec.testDescription}
Expected outcome: ${spec.expectedOutcome}${spec.testMethod ? `\nTest method: ${spec.testMethod}` : ''}

Code under test:
\`\`\`${language}
${context}
\`\`\`

The test must include:
1. All required imports
2. A test class or module with a descriptive test name
3. Setup of the objects under test, using the classes and methods from the code above
4. The test steps that exercise the behaviour
5. Assertions that check the expected outcome
6. A short comment explaining what the test verifies

Return ONLY the complete test code in a single \`\`\`${language} code block, with no explanation before or after it.`;
}

/** Extract the code from a fenced block; fall back to the whole reply. */
export function extractCode(reply: string): string {
  const blocks = [...reply.matchAll(/```[\w+#-]*\s*\n([\s\S]*?)```/g)].map((m) => m[1].trim());
  if (blocks.length > 0) {
    return blocks.reduce((longest, b) => (b.length > longest.length ? b : longest));
  }
  return reply.replace(/```[\w+#-]*/g, '').trim();
}

/** True when the code has nothing but imports/package lines, comments and blank lines. */
export function isImportsOnly(code: string): boolean {
  return code
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(\/\/|#(?!include)|\/\*|\*)/.test(l))
    .every((l) => /^(import|from|package|using|#include|require\(|const .*= require\(|use )/.test(l));
}

export { Step4ResponseSchema };
