from datetime import date, datetime
from typing import Optional, List
from sqlalchemy import JSON, BigInteger, Column, Integer
from sqlmodel import SQLModel, Field
from pydantic import BaseModel, Field as PydanticField, field_validator
import secrets
import re

def strip_html_tags(value: str) -> str:
    if not isinstance(value, str):
        return value
    return re.sub(r'<[^>]*>', '', value).strip()

class ChannelManagerSettings(SQLModel, table=True):
    """
    Settings specifically for Channel Manager connectivity (e.g. Channex).
    Separate from IntegrationSettings to avoid migration issues.
    """
    __tablename__ = "channel_manager_settings"
    
    id: str = Field(default_factory=lambda: secrets.token_urlsafe(8), primary_key=True)
    hotel_id: str = Field(foreign_key="hotels.id", unique=True, index=True)
    
    # Connection Details
    provider: str = Field(default="channex", max_length=50) # channex, siteminder, etc.
    provider_hotel_id: Optional[str] = Field(default=None, max_length=255) # The ID in the external system
    api_key: Optional[str] = Field(default=None, max_length=255) # If needed
    
    # Status
    is_connected: bool = Field(default=False)
    sync_enabled: bool = Field(default=False)
    sales_paused: bool = Field(default=False)  # hotelier's "stop selling on all OTAs" switch
    add_tax: bool = Field(default=False)  # add the hotel's room tax on top of rates sent to OTAs

    # Sync worker state
    last_synced_at: Optional[datetime] = Field(default=None)
    last_full_sync_at: Optional[datetime] = Field(default=None)
    last_error: Optional[str] = Field(default=None, max_length=1000)
    failures: int = Field(default=0)
    retry_at: Optional[datetime] = Field(default=None)
    lease_until: Optional[datetime] = Field(default=None)  # held by the process syncing this hotel
    
    # Metadata
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)

    @field_validator("provider", "provider_hotel_id", "api_key", mode="before")
    @classmethod
    def sanitize_strings(cls, v):
        return strip_html_tags(v)


class ChannelRoomMapping(SQLModel, table=True):
    """
    Maps a local RoomType to an OTA Room ID.
    Multi-channel support: One local room can map to multiple OTAs (via channel_name).
    """
    __tablename__ = "channel_room_mappings"
    
    id: str = Field(default_factory=lambda: secrets.token_urlsafe(16), primary_key=True)
    hotel_id: str = Field(foreign_key="hotels.id", index=True)
    
    local_room_id: str = Field(foreign_key="room_types.id") 
    # NULL = the virtual "Standard Rate" used when a hotel has no rate plans.
    # No FK: the mapping must outlive a deleted plan so sync can close it on OTAs.
    local_rate_plan_id: Optional[str] = Field(default=None, max_length=255)
    
    # OTA Details
    channel_name: str = Field(max_length=100) # gateway that issued the IDs, e.g. channex:staging.channex.io
    ota_room_id: str = Field(max_length=255) # Room type ID on the gateway
    ota_rate_plan_id: Optional[str] = Field(default=None, max_length=255)
    
    created_at: datetime = Field(default_factory=datetime.utcnow)

    @field_validator("channel_name", "ota_room_id", "ota_rate_plan_id", mode="before")
    @classmethod
    def sanitize_strings(cls, v):
        return strip_html_tags(v)


class ChannelLog(SQLModel, table=True):
    """
    Logs for sync activities (success/failure).
    """
    __tablename__ = "channel_logs"
    
    id: int = Field(default=None, primary_key=True)
    hotel_id: str = Field(foreign_key="hotels.id", index=True)
    
    type: str = Field(max_length=20) # success, error, info
    action: str = Field(max_length=100) # inventory_update, rate_update, booking_import
    message: str = Field(max_length=1000)
    details: Optional[str] = Field(default=None, max_length=5000) # JSON string for debug
    
    timestamp: datetime = Field(default_factory=datetime.utcnow)

    @field_validator("type", "action", "message", "details", mode="before")
    @classmethod
    def sanitize_strings(cls, v):
        return strip_html_tags(v)


class ChannelOutbox(SQLModel, table=True):
    """
    "This hotel changed" events, drained by the sync worker. Written by Postgres
    triggers (see triggers.py), so changes made by the Go booking service and the
    super admin console are captured too.
    """
    __tablename__ = "channel_outbox"

    id: Optional[int] = Field(
        default=None,
        sa_column=Column(BigInteger().with_variant(Integer, "sqlite"), primary_key=True, autoincrement=True),
    )
    hotel_id: str = Field(foreign_key="hotels.id", index=True, ondelete="CASCADE")
    # Values to send even if unchanged: {"all": true}, or
    # {"room": <gateway room ID>, "date_from", "date_to"} (inclusive).
    resend: Optional[dict] = Field(default=None, sa_column=Column(JSON(none_as_null=True)))
    created_at: datetime = Field(default_factory=datetime.utcnow)


class ChannelAriState(SQLModel, table=True):
    """Last values the gateway accepted, so that only real changes are sent."""
    __tablename__ = "channel_ari_state"

    remote_id: str = Field(primary_key=True, max_length=64)  # gateway room type or rate plan ID
    hotel_id: str = Field(foreign_key="hotels.id", index=True, ondelete="CASCADE")
    ranges: list = Field(default_factory=list, sa_column=Column(JSON))


class ChannelBooking(SQLModel, table=True):
    """Links an OTA reservation to its Staybooker booking."""
    __tablename__ = "channel_bookings"

    id: str = Field(primary_key=True, max_length=64)  # gateway booking ID
    hotel_id: str = Field(foreign_key="hotels.id", index=True, ondelete="CASCADE")
    booking_id: str = Field(foreign_key="bookings.id", index=True, ondelete="CASCADE")
    revision_id: str = Field(max_length=64)
    ota_name: str = Field(max_length=100)
    ota_reference: str = Field(max_length=255)
    commission: Optional[float] = Field(default=None)
    attention: Optional[str] = Field(default=None, max_length=1000)  # why staff must look at it
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)


# Pydantic Models for API

class ChannelStatusRead(BaseModel):
    available: bool  # Staybooker's gateway key is configured
    state: str  # off | setting_up | live | paused | error
    syncing: bool
    last_synced_at: Optional[datetime]
    last_error: Optional[str]
    sales_paused: bool
    add_tax: bool
    tax_is_exclusive: bool
    rooms: int
    rate_plans: int
    ota_bookings: int  # last 30 days
    needs_attention: int

class PreferencesUpdate(BaseModel):
    sales_paused: Optional[bool] = None
    add_tax: Optional[bool] = None

class ChannelsSessionCreate(BaseModel):
    channel: Optional[str] = PydanticField(default=None, pattern="^[A-Z0-9]{2,4}$")

class ConnectedChannelRead(BaseModel):
    id: str
    name: str
    channel: str
    is_active: bool

class OfferedChannelRead(BaseModel):
    name: str
    code: str

class ChannelsRead(BaseModel):
    connected: List[ConnectedChannelRead]
    popular: List[OfferedChannelRead]  # only those the gateway offers

class MappingRead(BaseModel):
    id: str
    room_name: str
    rate_plan_name: str
    is_open: bool

class OtaBookingRead(BaseModel):
    id: str
    booking_number: str
    ota_name: str
    ota_reference: str
    guest_name: str
    room_names: List[str]
    check_in: date
    check_out: date
    total_amount: float
    status: str
    attention: Optional[str]
    created_at: datetime

class PropertyStatusRead(BaseModel):
    hotel_id: str
    name: str
    is_current: bool
    state: str
    last_synced_at: Optional[datetime]
    needs_attention: int

class ReferenceRead(BaseModel):
    label: str
    id: str

class ChannelLogRead(BaseModel):
    id: int
    type: str
    action: str
    message: str
    references: List[ReferenceRead]  # IDs to quote to the gateway's support
    timestamp: datetime
