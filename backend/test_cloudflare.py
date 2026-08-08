from playwright.sync_api import sync_playwright
import time

def test_cloudflare_security():
    with sync_playwright() as p:
        # Launching in headed mode (headless=False) so you can visually see the Cloudflare challenge
        browser = p.chromium.launch(headless=False)
        
        # Creating a context with a standard user agent
        context = browser.new_context(
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        )
        
        page = context.new_page()
        
        target_url = "https://app.staybooker.ai/login"
        print(f"Navigating to {target_url}...")
        
        # Go to the URL
        response = page.goto(target_url)
        
        print(f"Initial Response Status: {response.status}")
        
        # Cloudflare often takes a few seconds to perform its JS challenges.
        print("Waiting for 10 seconds to observe Cloudflare's behavior...")
        page.wait_for_timeout(100000)
        
        print(f"Final Page Title: {page.title()}")
        
        # Capture a screenshot to see if it's stuck on the challenge page or got through
        screenshot_path = "cf_security_test.png"
        page.screenshot(path=screenshot_path)
        print(f"Screenshot saved to {screenshot_path}")
        
        # Close the browser
        browser.close()

if __name__ == "__main__":
    test_cloudflare_security()
