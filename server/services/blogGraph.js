require('dotenv').config();
const {GoogleGenAI} = require("@google/genai");
const {
    StateGraph,
    Annotation,
    START,
    END,
    MemorySaver,
    Command,
    interrupt,
} = require ('@langchain/langgraph');
const { ObjectId } = require('mongodb');
const {getDB}=require('../config/db');
// Prefer explicit API key when provided, otherwise allow ADC (Application Default Credentials)
const genAIKey = process.env.GEMINI_API_KEY?.trim();

function createGenAIClient(useKey = true) {
    if (useKey && genAIKey) {
        return new GoogleGenAI({ apiKey: genAIKey });
    }
    return new GoogleGenAI();
}

const genAI = createGenAIClient(true);

function extractGenAIText(result) {
    if (!result) return '';
    if (typeof result.text === 'string' && result.text.trim()) return result.text.trim();
    try {
        const out = result.output || result.outputs || result.candidates;
        if (Array.isArray(out) && out[0]) {
            const content = out[0].content || out[0]?.message?.content;
            if (Array.isArray(content) && content[0] && typeof content[0].text === 'string') {
                return content[0].text.trim();
            }
            if (typeof out[0].text === 'string') return out[0].text.trim();
        }
    } catch (e) {
        // ignore and fallback
    }
    return '';
}

async function callGenAI(requestFn) {
    try {
        return await requestFn(genAI);
    } catch (err) {
        const badToken = err?.message?.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED')
            || err?.message?.includes('invalid authentication credentials');
        if (badToken && genAIKey) {
            console.warn('Gemini API key returned unsupported token type; retrying with ADC.');
            const adcClient = createGenAIClient(false);
            return await requestFn(adcClient);
        }
        throw err;
    }
}
function parseJson(text){
    try{
        return JSON.parse(text.replace(/```json|```/g, '').trim());
    } catch (error) {
        return null;
    }
}

const BlogState = Annotation.Root({
    topic: Annotation(),
    outline: Annotation(),
    draft: Annotation(),
    seoTitle: Annotation(),
    metaDescription: Annotation(),
    slug: Annotation(),
    feedback: Annotation(),
    status: Annotation(),
    blogId: Annotation(),
    revisionCount: Annotation(),
    decision: Annotation(),
});

async function outlineNode(state){
    const prompt =
                'You are an SEO content strategist for ShopMate,an e-commerce store.\n'
                +
                `Write a structured blog outline for the topic : "${state.topic}"\n`+
                'Use markdown with H2/H3 headings and one-line note under each heading.\n' +
                'Return ONLY the outline markdown,nothing else.';
    try {
        const result = await callGenAI((client) => client.models.generateContent({ model: 'gemini-2.5-flash', contents: prompt }));
        const outline = extractGenAIText(result);
        if (!outline) throw new Error('Failed to generate outline');
        return { outline };
    } catch (err) {
        console.error('GenAI outline generation error:', err && err.stack ? err.stack : err);
        throw new Error('LLM generation/auth error: ' + (err?.message || String(err)));
    }
}

async function draftNode(state){
    const humanFeedback = Boolean(state.feedback);
    const prompt =
        'You are an expert SEO content writer for ShopMAte,an e commerce store.\n'+
        `Topic: "${state.topic}"\n\n`+
        `Outline:\n${state.outline}\n\n`+
        (humanFeedback
            ? `Revise your PREVIOUS draft to address the users feedback.\n`+
              `Previous draft: \n${state.draft}\n\nUser Feedback:\n${state.feedback}\n\n` : '')+
        'Write the full blog post in markdown,naturally using the target keywords.\n'+
        'Return ONLY a JSON object (no markdown fences) with:\n'+
        '{\n'+
        '"seoTitle": "An SEO-optimized title (<=60 chars)",\n'+
        '"metaDescription": "An SEO-optimized meta description (<=160 chars)",\n'+
        '"slug": "a-utl-friendly-slug",\n'+
        '"content" : "The full blog post"\n' +
        '}';

    try {
        const result = await callGenAI((client) => client.models.generateContent({ model: 'gemini-2.5-flash', contents: prompt }));
        const text = extractGenAIText(result) || '';
        const parsed = parseJson(text) || {};
        const draft = parsed.content || '';
        const seoTitle = parsed.seoTitle || state.topic;
        const metaDescription = parsed.metaDescription || '';
        const slug = parsed.slug || state.topic.toLowerCase().replace(/\s+/g, '-');
        return {
            draft,
            seoTitle,
            metaDescription,
            slug,
            revisionCount: (state.revisionCount || 0) + 1,
        };
    } catch (err) {
        console.error('GenAI draft generation error:', err && err.stack ? err.stack : err);
        throw new Error('LLM generation/auth error: ' + (err?.message || String(err)));
    }
}

async function saveDraftNode(state){
    const db = getDB();
    await db.collection('blogs').updateOne(
        {_id: new ObjectId(state.blogId)},
        {
            $set: {
                outline: state.outline,
                draft: state.draft,
                seoTitle: state.seoTitle,
                metaDescription: state.metaDescription,
                slug: state.slug,
                status: 'in_review',
                revisionCount: state.revisionCount,
                updatedAt: new Date(),

            },
        }
    );
    return {status: 'success'};
}

async function reviewNode(state){
    const decision = interrupt(
        {
            type: 'review',
            blogId: state.blogId,
            revisionCount: state.revisionCount,
            draft: state.draft,
            outline: state.outline,
        }
    );
    if(decision && decision.action === 'approve'){
        return {decision: 'approve', status: 'approved'};
    }
    return {
        decision: 'reject',
        feedback: (decision && decision.feedback) || '',
        status: 'draft',
    };
}

async function publishNode(state){
    const now = new Date();
    await getDB().collection('blogs').updateOne(
        {
            _id: new ObjectId(state.blogId)
        },
        {
            $set: {
                status: 'published',
                publishedAt: now,
                updatedAt: now,
            }
        }
    );
    return {status: 'published'};
}

function routeAfterReview(state){
    return state.decision === 'approve' ? 'approve' : 'reject';
}

const graph = new StateGraph(BlogState)
    .addNode('outline_node', outlineNode)
    .addNode('draft_node', draftNode)
    .addNode('save_draft', saveDraftNode)
    .addNode('review', reviewNode)
    .addNode('publish', publishNode)
    .addEdge(START,'outline_node')
    .addEdge('outline_node','draft_node')
    .addEdge('draft_node','save_draft')
    .addEdge('save_draft','review')
    .addConditionalEdges('review',routeAfterReview,
        {
            approve: 'publish',
            reject: 'draft_node',
        }
    )
    .addEdge('publish',END)
    .compile({checkpointer: new MemorySaver()});

async function startRun(threadId,input){
    return graph.invoke(
        input,
        {configurable: {thread_id: threadId}}
    );
}

async function resumeRun(threadId, resumeValue){
    return graph.invoke(
        new Command({resume: resumeValue}),
        {configurable: {thread_id: threadId} }
    );
}
module.exports = {startRun,resumeRun}; 