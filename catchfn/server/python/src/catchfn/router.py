from typing import List

from superfunctions.http import HttpMethod, Request, Response, Route, RouteContext
from .service import CatchFnService
from .types import BugReportEvent

def create_catchfn_router(service: CatchFnService) -> List[Route]:
    async def create_bug(req: Request, ctx: RouteContext) -> Response:
        try:
            data = await req.json()
            report = BugReportEvent(**data)
            await service.create_bug(report)
            return Response(status=201, body=report.model_dump())
        except Exception as e:
            # In production, proper error handling
            print(f"Error creating bug: {e}")
            return Response(status=400, body={"error": str(e)})

    async def get_bug(req: Request, ctx: RouteContext) -> Response:
        bug_id = ctx.params.get("id")
        bug = await service.get_bug(bug_id)
        if not bug:
            return Response(status=404, body={"error": "Bug not found"})
        return Response(body=bug.model_dump())

    async def list_bugs(req: Request, ctx: RouteContext) -> Response:
        limit = int(ctx.query.get("limit", 50))
        offset = int(ctx.query.get("offset", 0))
        bugs = await service.list_bugs(limit, offset)
        return Response(body=[b.model_dump() for b in bugs])

    return [
        Route(method=HttpMethod.POST, path="/bugs", handler=create_bug),
        Route(method=HttpMethod.GET, path="/bugs/:id", handler=get_bug),
        Route(method=HttpMethod.GET, path="/bugs", handler=list_bugs),
    ]
