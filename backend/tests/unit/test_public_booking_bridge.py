"""Bridge contract tests; no application database or payment gateway is used."""
import json
import unittest
from unittest.mock import AsyncMock, patch

from app.system.public_booking_bridge import deliver_public_booking_event


class PublicBookingBridgeTests(unittest.IsolatedAsyncioTestCase):
    async def test_confirmed_event_reaches_only_owning_hotel(self):
        data = {"hotel_id": "hotel-1", "booking_number": "BK-TEST"}
        with patch("app.system.public_booking_bridge.broadcast_to_hotel", new_callable=AsyncMock) as broadcast:
            await deliver_public_booking_event(json.dumps({
                "hotel_id": "hotel-1", "type": "booking_confirmed", "data": data,
            }))
            broadcast.assert_awaited_once_with("hotel-1", "booking_updated", data)

    async def test_rejects_cross_tenant_and_malformed_events(self):
        cases = [
            "[]", "invalid json", "x" * 16_385,
            json.dumps({"hotel_id": "hotel-1", "type": "booking_created", "data": {"hotel_id": "hotel-2"}}),
            json.dumps({"hotel_id": "hotel-1", "type": "unrecognized", "data": {"hotel_id": "hotel-1"}}),
        ]
        with patch("app.system.public_booking_bridge.broadcast_to_hotel", new_callable=AsyncMock) as broadcast:
            for raw in cases:
                with self.subTest(raw=raw[:100]), self.assertRaises(ValueError):
                    await deliver_public_booking_event(raw)
            broadcast.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
