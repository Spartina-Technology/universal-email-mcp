import contextlib
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import re
import sys
import unittest
from unittest.mock import patch
import urllib.error

src=Path(sys.argv.pop(1)).read_text()
script=re.search(r"python3 - <<'PY'\n(.*?)\n +PY\s*$",src,re.S).group(1)
code=compile("\n".join(line[10:] for line in script.splitlines()), "probe-workflow", "exec")
namespace={}
# The project constants are source fixtures, not credentials; extract without running the probe.
exec(next(x[10:] for x in script.splitlines() if x.startswith("          pid=")),namespace)

class Reply(BytesIO):
    status=200

class Test(unittest.TestCase):
    def run_probe(self, responses, env=None):
        out=StringIO()
        def read(req, timeout):
            self.assertEqual(req.get_method(),"GET")
            n=responses.pop(0)
            if isinstance(n,int):
                raise urllib.error.HTTPError(req.full_url,n,"denied",{},BytesIO(b'{"error":{"secret":"MOCK_PRIVATE"}}'))
            if isinstance(n,BaseException):
                raise n
            return Reply(json.dumps(n).encode())
        with patch.dict(os.environ,{"LEGACY_VERCEL_TOKEN":"fake-a","EMAIL_VERCEL_TOKEN":"fake-b"} if env is None else env,clear=True),patch("urllib.request.urlopen",read),contextlib.redirect_stdout(out):
            try:
                exec(code,{})
                rc=0
            except SystemExit as e:
                rc=e.code
        self.assertFalse(responses)
        return rc,out.getvalue()

    def test_two_404s_fail_truthfully_and_do_not_print_error_body(self):
        rc,out=self.run_probe([404,404])
        self.assertNotIn("MOCK_PRIVATE",out)
        self.assertEqual(rc,2)
        self.assertIn("RESULT=VERCEL_ACCESS_BLOCKED",out)

    def test_no_credentials_available(self):
        rc,out=self.run_probe([],env={})
        self.assertEqual(rc,2)
        self.assertIn("RESULT=NO_CONFIGURED_TOKEN",out)

    def test_metadata_permissions_denied(self):
        rc,out=self.run_probe([{"id":namespace["pid"],"name":"jinhong"},403])
        self.assertEqual(rc,3)
        self.assertIn("RESULT=ENV_METADATA_UNAVAILABLE",out)
        self.assertNotIn("MOCK_PRIVATE",out)

    def test_not_the_expected_project(self):
        rc,out=self.run_probe([{"id":"other","name":"jinhong"},403])
        self.assertEqual(rc,2)
        self.assertNotIn("PROJECT_IDENTITY_OK",out)

    def test_valid_metadata_keeps_values_private(self):
        rc,out=self.run_probe([{"id":namespace["pid"],"name":"jinhong"},
            {"envs":[{"key":"JINHONG_AGENT_AUTH_MODE","value":"MOCK_PRIVATE","target":["production"],"type":"encrypted"}]}])
        self.assertEqual(rc,0)
        self.assertIn("RESULT=READ_ONLY_METADATA_COMPLETE",out)
        self.assertNotIn("MOCK_PRIVATE",out)

    def test_https_timeout_is_not_project_permission_denial(self):
        rc,out=self.run_probe([TimeoutError()])
        self.assertEqual(rc,4)
        self.assertIn("RESULT=TRANSPORT_ERROR",out)

if __name__=="__main__":
    unittest.main(verbosity=2)
