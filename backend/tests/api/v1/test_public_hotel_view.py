from app.brand_console.hotel import Hotel
from app.guest_booking.hotels import _guest_view


def test_guest_view_hides_staff_settings():
    hotel = Hotel(
        name="H", slug="h", photos=[{"url": "a"}], ai_api_key_vault_id="v",
        settings={"currency": "INR", "razorpay_key_id": "rzp_x", "show_last_booked": False,
                  "email_cc_list": "staff@example.test", "notify_new_booking": True,
                  "whatsapp_template_booking_confirmed": "t"},
    )
    view = _guest_view(hotel)
    assert view["photos"] == [{"url": "a"}]
    assert view["settings"] == {"currency": "INR", "razorpay_key_id": "rzp_x", "show_last_booked": False}
    assert not [k for k in view if k.startswith(("ai_", "has_"))]
