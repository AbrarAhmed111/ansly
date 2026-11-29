"""
Central API Router.
Mounts versioned domain routes under /api/v1.
"""

from fastapi import APIRouter

from src.app.api.routes.answers import router as answers_router
from src.app.api.routes.applications import router as applications_router
from src.app.api.routes.email_connection import router as email_connection_router
from src.app.api.routes.events import router as events_router
from src.app.api.routes.job_contacts import router as job_contacts_router
from src.app.api.routes.job_discovery import router as job_discovery_router
from src.app.api.routes.job_outreach import router as job_outreach_router
from src.app.api.routes.jobs import router as jobs_router
from src.app.api.routes.lead_emails import router as lead_emails_router
from src.app.api.routes.leads import router as leads_router
from src.app.api.routes.memory import router as memory_router
from src.app.api.routes.profile import router as profile_router
from src.app.api.routes.resumes import router as resumes_router
from src.app.api.routes.saved_answers import router as saved_answers_router
from src.app.api.routes.tailorings import router as tailorings_router

api_router = APIRouter(prefix="/api/v1")

api_router.include_router(answers_router)
api_router.include_router(applications_router)
api_router.include_router(saved_answers_router)
api_router.include_router(events_router)
api_router.include_router(profile_router)
api_router.include_router(memory_router)
api_router.include_router(resumes_router)
api_router.include_router(jobs_router)
api_router.include_router(job_discovery_router)
api_router.include_router(job_contacts_router)
api_router.include_router(job_outreach_router)
api_router.include_router(leads_router)
api_router.include_router(lead_emails_router)
api_router.include_router(email_connection_router)
api_router.include_router(tailorings_router)
