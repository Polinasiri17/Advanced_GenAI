const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/authenticate');
const authorizeRoles = require('../middleware/authorization');
const blogService = require('../services/blogService');
const {startRun,resumeRun} = require('../services/blogGraph');

router.use(authenticate, authorizeRoles('admin'));

router.post('/generate',async(req,res)=>{
    try{
        console.log('Blog generate request by', req.user && req.user.email, 'body:', req.body);
        const {topic} = req.body;
        if(!topic){
            return res.status(400).json({error: 'topic is required'});
        }
        const{blogId,threadId}=await blogService.createBlog({topic,createdBy: req.user.id});
        // If no LLM API key configured, skip the LangGraph run and mark draft for review
        if(!process.env.GEMINI_API_KEY){
            console.warn('GEMINI_API_KEY not configured — creating placeholder content for blog', blogId);
            const slug = topic.toLowerCase().replace(/\s+/g, '-').replace(/[^\w-]/g, '');
            const seoTitle = `${topic} - ShopMATE`;
            const metaDescription = `An overview and guide about ${topic}.`;
            const outline = [`Introduction to ${topic}`, `Key features and benefits`, `How to choose the best ${topic}`, `Conclusion and recommendations`].join('\n');
            const draft = `# ${topic}\n\nThis is a placeholder draft for ${topic}.\n\n${topic} have many features and use-cases...\n\n(Replace with generated content when LLM is available)`;
            await blogService.updateBlog(blogId, { seoTitle, metaDescription, slug, outline, draft });
            await blogService.setStatus(blogId,'in_review');
            const blog = await blogService.getById(blogId);
            return res.status(201).json(blog);
        }
        try {
            await startRun(threadId,{topic,blogId});
        } catch (err) {
            console.error('LangGraph startRun failed, marking draft for review:', err && err.stack ? err.stack : err);
            // create placeholder content so the UI shows something useful for review
            try {
                const slug = topic.toLowerCase().replace(/\s+/g, '-').replace(/[^\w-]/g, '');
                const seoTitle = `${topic} - ShopMATE`;
                const metaDescription = `An overview and guide about ${topic}.`;
                const outline = [`Introduction to ${topic}`, `Key features and benefits`, `How to choose the best ${topic}`, `Conclusion and recommendations`].join('\n');
                // sanitize error: pull a short message if possible
                let reason = 'LLM unavailable';
                try {
                    if (err && err.error && err.error.message) reason = err.error.message;
                    else if (err && err.message) reason = err.message;
                } catch (e) {
                    reason = String(err);
                }
                // keep the reason concise
                reason = String(reason).split('\n')[0].slice(0, 300);
                const draft = `# ${topic}\n\nThis is a fallback draft generated after LLM failure.\n\nReason: ${reason}\n\n${topic} have many features and use-cases...\n\n(Replace with generated content when LLM is available)`;
                await blogService.updateBlog(blogId, { seoTitle, metaDescription, slug, outline, draft });
            } catch (uErr) {
                console.error('Failed to write placeholder content:', uErr);
            }
            await blogService.setStatus(blogId,'in_review');
            const blog = await blogService.getById(blogId);
            return res.status(201).json(blog);
        }
        const blog = await blogService.getById(blogId);
        res.status(201).json(blog);
        }
        catch(error){
            console.error('Error in blogs generate', error && error.stack ? error.stack : error);
            res.status(500).json({error: 'Failed to genrate blog'});
        }
});

router.post('/:id/decision',async (req,res)=>{
    try{
        const {action,feedback}=req.body;
        if(action!=='approve' && action!=='reject'){
            return res.status(400).json({error: "action must be approve or reject"})
        }

        const blog = await blogService.getById(req.params.id);
        if(!blog){
            return res.status(404).json({error: 'Blog not found'});
        }

        await resumeRun(blog.threadId,{action,feedback});
        const updated = await blogService.getById(req.params.id);
        res.json(updated);
    }
    catch(error){
        console.error('Error in blogs in id in decision:',error);
        res.status(500).json({error: 'Failed to submit decision'});
    }
});

router.get('/:id',async (req,res)=>{
    try {
        const blog = await blogService.getById(req.params.id);
        if(!blog){
            return res.status(404).json({error: 'Blog not found'});
        }
        res.json(blog);
    }
    catch(error){
        console.error('Error in GET.blogs/id:',error);
        res.status(500).json({error: 'Failed to fetch blog'});
    }
});

router.get('/',async (req,res)=>{
    try {
        const blogs = await blogService.listByStatus(req.query.status);
        res.json(blogs);
    }

    catch(error){
        console.error('Error in Get blogs:',error);
        res.status(500).json({error: 'Failed to list blogs'});
    }
});

router.delete('/:id', async (req, res) => {
    try {
        const blog = await blogService.getById(req.params.id);
        if (!blog) return res.status(404).json({ error: 'Blog not found' });
        await blogService.deleteBlog(req.params.id);
        res.json({ message: 'Blog deleted' });
    } catch (error) {
        console.error('Error deleting blog:', error);
        res.status(500).json({ error: 'Failed to delete blog' });
    }
});

// Retry generation for an existing blog (admin)
router.post('/:id/regenerate', async (req, res) => {
    try {
        const blog = await blogService.getById(req.params.id);
        if (!blog) return res.status(404).json({ error: 'Blog not found' });
        // mark as draft while regenerating
        await blogService.updateBlog(req.params.id, { status: 'draft' });
        try {
            await startRun(blog.threadId, { topic: blog.topic, blogId: req.params.id });
        } catch (err) {
            console.error('Regeneration failed, falling back to placeholder for review:', err && err.stack ? err.stack : err);
            // create sanitized placeholder similar to /generate fallback
            try {
                const topic = blog.topic || 'Untitled';
                const slug = topic.toLowerCase().replace(/\s+/g, '-').replace(/[^\w-]/g, '');
                const seoTitle = `${topic} - ShopMATE`;
                const metaDescription = `An overview and guide about ${topic}.`;
                const outline = [`Introduction to ${topic}`, `Key features and benefits`, `How to choose the best ${topic}`, `Conclusion and recommendations`].join('\n');
                let reason = 'LLM unavailable';
                try {
                    if (err && err.error && err.error.message) reason = err.error.message;
                    else if (err && err.message) reason = err.message;
                } catch (e) { reason = String(err); }
                reason = String(reason).split('\n')[0].slice(0, 300);
                const draft = `# ${topic}\n\nThis is a fallback draft generated after LLM failure.\n\nReason: ${reason}\n\n${topic} have many features and use-cases...\n\n(Replace with generated content when LLM is available)`;
                await blogService.updateBlog(req.params.id, { seoTitle, metaDescription, slug, outline, draft });
            } catch (uErr) {
                console.error('Failed to write regenerate placeholder content:', uErr);
            }
            await blogService.setStatus(req.params.id, 'in_review');
            const updated = await blogService.getById(req.params.id);
            return res.status(200).json(updated);
        }
        const updated = await blogService.getById(req.params.id);
        res.json(updated);
    } catch (error) {
        console.error('Error in regenerate route:', error);
        res.status(500).json({ error: 'Failed to regenerate blog' });
    }
});

module.exports=router;
