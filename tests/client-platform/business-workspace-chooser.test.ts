import { beforeEach,describe,expect,it,vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
const mock=vi.hoisted(()=>({auth:vi.fn(),owned:vi.fn(),memberships:vi.fn()}));
vi.mock("@/lib/auth/guards",()=>({requireAuth:mock.auth}));
vi.mock("@/lib/db/prisma",()=>({prisma:{store:{findMany:mock.owned},storeEmployeeMembership:{findMany:mock.memberships}}}));
import BusinessWorkspacesPage from "@/app/business-workspaces/page";
beforeEach(()=>{vi.resetAllMocks();mock.auth.mockResolvedValue({id:"worker",role:"CUSTOMER",status:"ACTIVE"});});
describe("business workspace chooser",()=>{
  it("lists only owner/active employee relationships and isolates explicit navigation",async()=>{
    mock.owned.mockResolvedValue([{id:"shop-a",name:"Owner business",status:"ACTIVE"}]);
    mock.memberships.mockResolvedValue([{store:{id:"shop-a",name:"Duplicate",status:"ACTIVE"}},{store:{id:"shop-b",name:"Employee business",status:"ACTIVE"}}]);
    const html=renderToStaticMarkup(await BusinessWorkspacesPage());
    expect(html).toContain("/store/workspace?storeId=shop-a");
    expect(html).toContain("/store/workspace?storeId=shop-b");
    expect(html).toContain("Personal account");
    expect(html).not.toContain("Duplicate");
    expect(mock.owned.mock.calls[0][0].where).toEqual({ownerUserId:"worker",status:{notIn:["SUSPENDED","DISABLED"]}});
    expect(mock.memberships.mock.calls[0][0].where).toEqual({userId:"worker",status:"ACTIVE",store:{status:"ACTIVE"}});
  });
  it("does not load business relationships for an inactive account",async()=>{
    mock.auth.mockResolvedValue({id:"worker",role:"CUSTOMER",status:"DISABLED"});
    expect(renderToStaticMarkup(await BusinessWorkspacesPage())).toContain("No accessible businesses");
    expect(mock.owned).not.toHaveBeenCalled();expect(mock.memberships).not.toHaveBeenCalled();
  });
});
