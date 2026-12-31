"""Forms on the StayBooker website (landing/), emailed to our own team."""
from html import escape
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, EmailStr, Field

from app.core.utils.config import get_settings
from app.core.utils.limiter import limiter
from app.services.email_service import EmailService

router = APIRouter(prefix="/contact", tags=["Website Contact"])


class _WebsiteForm(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=100)
    email: EmailStr
    website: str = Field(default="", max_length=500)  # hidden on the page: only bots fill it


class DemoRequest(_WebsiteForm):
    hotel: str = Field(min_length=1, max_length=150)
    rooms: str = Field(default="", max_length=50)


class DeletionRequest(_WebsiteForm):
    phone: str = Field(default="", max_length=30)
    booking_reference: str = Field(default="", max_length=100)
    details: str = Field(default="", max_length=3000)
    consent: Literal["yes"]


async def _email_team(to: str, subject: str, form: _WebsiteForm) -> dict:
    if form.website:
        return {"sent": True}  # do not tell the bot
    rows = "".join(
        f"<tr><th align='left' valign='top'>{label.replace('_', ' ').capitalize()}</th>"
        f"<td style='white-space:pre-wrap'>{escape(str(value))}</td></tr>"
        for label, value in form.model_dump(exclude={"website"}).items() if value
    )
    service = EmailService()
    # Reply-To is the visitor, so the team can answer from their inbox.
    if not await service._send_email(
        [to], subject, f"<table cellpadding='6'>{rows}</table>", service._get_sender(), reply_to=form.email
    ):
        raise HTTPException(status_code=502, detail="Could not send your request")
    return {"sent": True}


@router.post("/demo-request")
@limiter.limit("5/hour")
async def demo_request(request: Request, form: DemoRequest):
    return await _email_team(get_settings().DEMO_REQUEST_EMAIL, "New demo request from the website", form)


@router.post("/deletion-request")
@limiter.limit("5/hour")
async def deletion_request(request: Request, form: DeletionRequest):
    return await _email_team(get_settings().PRIVACY_REQUEST_EMAIL, "Data deletion request from the website", form)
