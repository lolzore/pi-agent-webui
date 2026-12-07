Do not referance any issue numbers from any gitserver in the source code comments.
Reply to every issue on the gitserver whit the fix, how you did it and why.
Do not push any releases.
Keep the codebase as clean/easy to read as you can.
Make sure to run a lint.
Make sure that the codebase is broken up into many small easy to make sense replaceable code (example ./web/src).
Never run the full matrix verification, only when the user asks for it. Docker (if avalible) is a must (not whit the full matrix).
Never merge to main (only when the user asks for it). Always make a pr whit the list of all the changes, easy to read.