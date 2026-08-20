"""
Booking & Guest Models
Complete booking flow ke liye.
Frontend Booking, Guest, BookingRoom interfaces se match.
"""
from sqlmodel import SQLModel, Field, Relationship, Column
from sqlalchemy import JSON
from pydantic import EmailStr, field_validator
from typing import Optional, List, TYPE_CHECKING
from datetime import datetime, date
from enum import Enum
import uuid
import re

if TYPE_CHECKING:
    from app.brand_console.hotel import Hotel
    from app.payments.payment import Payment


class BookingStatus(str, Enum):
    """Booking statuses - Frontend BookingStatus se match"""
    PENDING = "pending"
    CONFIRMED = "confirmed"
    CANCELLED = "cancelled"
    CHECKED_IN = "checked_in"
    CHECKED_OUT = "checked_out"
    CANCEL_REQUESTED = "cancel_requested"


class BookingSource(str, Enum):
    """Booking sources / acquisition channels — must stay in sync with the
    frontend BOOKING_SOURCES list (CreateBookingDialog) and sourceLabels (Bookings page)."""
    DIRECT = "direct"
    BOOKING_ENGINE = "booking_engine"
    MANUAL = "manual"
    AI_AGENT = "ai_agent"
    # Acquisition channels selectable when a hotelier records a booking manually
    WALK_IN = "walk_in"
    PHONE = "phone"
    ONLINE = "online"
    BOOKING_COM = "booking_com"
    AGODA = "agoda"
    AIRBNB = "airbnb"
    GOIBIBO = "goibibo"
    MAKEMYTRIP = "makemytrip"
    TRAVEL_AGENT = "travel_agent"
    CORPORATE = "corporate"
    WHATSAPP = "whatsapp"


class GuestBase(SQLModel):
    """Guest base fields"""
    first_name: str
    last_name: str
    email: EmailStr = Field(index=True)
    phone: Optional[str] = Field(default=None, max_length=20)
    nationality: Optional[str] = None
    id_type: Optional[str] = None
    id_number: Optional[str] = None
    address: Optional[str] = None

    @field_validator("first_name", "last_name", mode="before")
    @classmethod
    def strip_html_guest(cls, v: str) -> str:
        if v:
            return re.sub(r'<[^>]*>', '', v)
        return v


class Guest(GuestBase, table=True):
    """Guest table - Frontend Guest interface se match"""
    __tablename__ = "guests"
    
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    hotel_id: str = Field(foreign_key="hotels.id", index=True)
    created_at: datetime = Field(default_factory=datetime.utcnow)
    
    # Relationships
    bookings: List["Booking"] = Relationship(back_populates="guest")


class GuestCreate(GuestBase):
    """Guest create schema"""
    pass


class GuestRead(GuestBase):
    """Guest response"""
    id: str
    hotel_id: str
    created_at: datetime


class BookingRoom(SQLModel):
    """Embedded booking room - Frontend BookingRoom se match"""
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    room_type_id: str
    room_type_name: str
    rate_plan_id: str
    rate_plan_name: str
    guests: int = 1
    children: int = 0
    price_per_night: float
    total_price: float
    cancellation_policy: Optional[str] = None


class BookingBase(SQLModel):
    """Booking base fields"""
    check_in: date = Field(index=True)
    check_out: date = Field(index=True)
    status: BookingStatus = Field(default=BookingStatus.PENDING, index=True)
    total_amount: float = Field(ge=0)
    paid_amount: float = Field(default=0, ge=0)
    special_requests: Optional[str] = None
    promo_code: Optional[str] = None
    source: BookingSource = Field(default=BookingSource.DIRECT)
    cancellation_fee: float = Field(default=0.0, ge=0)
    refund_amount: float = Field(default=0.0, ge=0)
    refund_status: Optional[str] = Field(default="none")
    subtotal_amount: float = Field(default=0.0)
    tax_amount: float = Field(default=0.0)
    discount_amount: float = Field(default=0.0)
    loyalty_points_earned: float = Field(default=0.0, ge=0)
    loyalty_points_redeemed: float = Field(default=0.0, ge=0)


class Booking(BookingBase, table=True):
    """
    Booking table - Frontend Booking interface se match.
    Rooms JSON array mein store hote hain.
    """
    __tablename__ = "bookings"
    
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    hotel_id: str = Field(foreign_key="hotels.id", index=True)
    guest_id: str = Field(foreign_key="guests.id", index=True)
    booking_number: str = Field(unique=True, index=True)
    
    # Rooms JSON array mein
    rooms: List[dict] = Field(default_factory=list, sa_column=Column(JSON))
    # Addons JSON array mein
    addons: List[dict] = Field(default_factory=list, sa_column=Column(JSON))
    tax_details: dict = Field(default_factory=dict, sa_column=Column(JSON))

    # DB-01: indexed — bookings are routinely sorted/filtered by created_at.
    created_at: datetime = Field(default_factory=datetime.utcnow, index=True)
    updated_at: datetime = Field(default_factory=datetime.utcnow)

    # Abandoned-booking recovery: timestamp of the last recovery nudge sent
    # (WhatsApp/email). NULL = never nudged. Prevents re-spamming the guest.
    recovery_sent_at: Optional[datetime] = Field(default=None)

    # True once this booking's promo usage and loyalty-point spend have been
    # applied. Promo/point consumption happens at CONFIRMATION, not creation —
    # an abandoned PENDING checkout must not burn a limited promo or the
    # guest's points. Also makes the apply idempotent across the two
    # confirmation paths (/razorpay/verify and the webhook).
    incentives_committed: bool = Field(default=False)
    
    # Relationships
    hotel: Optional["Hotel"] = Relationship(back_populates="bookings")
    payments: List["Payment"] = Relationship(back_populates="booking")
    guest: Optional["Guest"] = Relationship(back_populates="bookings")


class BookingCreate(SQLModel):
    """Booking creation"""
    check_in: date
    check_out: date
    guest: GuestCreate
    rooms: List[dict]
    addons: List[dict] = []
    special_requests: Optional[str] = None
    promo_code: Optional[str] = None
    source: BookingSource = BookingSource.MANUAL


class BookingRead(BookingBase):
    """Booking response - Frontend Booking match"""
    id: str
    hotel_id: str
    booking_number: str
    guest: GuestRead
    rooms: List[dict]
    addons: List[dict] = []
    created_at: datetime
    updated_at: datetime


class BookingUpdate(SQLModel):
    """Booking status update"""
    status: Optional[BookingStatus] = None
    paid_amount: Optional[float] = None
    special_requests: Optional[str] = None

